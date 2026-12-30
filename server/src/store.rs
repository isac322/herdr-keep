use crate::domain::DomainError;
use crate::domain::path::verified_folder_key;
use crate::domain::session::{LiveRuntime, SessionAggregate, StoredSessionRow, WakeSignal};
use crate::domain::settings::{
    FLEET_SYNCED_KEYS, FleetSettingEntry, PROJECT_OVERRIDE_MAP_KEYS, SYNCED_SETTINGS_KEYS,
    compare_hlc, compute_effective_settings, default_session_handoff_map, inherited_setting,
    normalize_stored_override_entry, normalize_stored_setting_entry, parse_hlc_timestamp,
    sparse_machine_override,
};
use crate::protocol::EventBus;
use crate::protocol::domain::{
    DomainEvent, EventLogEntry, GitInfoRecord, HandoffBanner, HandoffLineage, HandoffTransferView,
    MachineStateSnapshot, PaneLayoutNode, PrInfoRecord, ProjectRecord, SecondaryPaneSnapshot,
    SessionSnapshot, SessionView, SyncSinceOutcome, TrackedPr, WakeOrigin,
};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, RwLock, RwLockReadGuard, RwLockWriteGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use thiserror::Error;
use uhlc::{HLC, HLCBuilder};

pub type SessionPrCommit = (
    SessionAggregate,
    Vec<TrackedPr>,
    EventLogEntry,
    PublishTicket,
);
pub type SessionTransitionCommit = (
    SessionAggregate,
    Vec<TrackedPr>,
    Option<(EventLogEntry, PublishTicket)>,
);

#[derive(Default)]
struct PublishQueueState {
    in_flight: BTreeMap<i64, Option<(EventBus, DomainEvent)>>,
}

fn drain_ready_publish_queue(state: &mut PublishQueueState) {
    // Keep the publish_queue lock across every bus.send(ev) so commits drain and
    // hit the broadcast channel strictly in ascending SQLite commit sequence order.
    while let Some(entry) = state.in_flight.first_entry() {
        if entry.get().is_none() {
            break;
        }
        if let Some((bus, event)) = entry.remove() {
            let _ = bus.send(event);
        }
    }
}

/// Reservation token for a committed `event_log` sequence entry awaiting post-commit
/// view projection before publication onto [`EventBus`].
#[must_use = "publish or cancel the ticket, or dropping it releases the commit-order queue"]
pub struct PublishTicket {
    queue: Arc<Mutex<PublishQueueState>>,
    seq: i64,
    completed: bool,
    cancel_reset: Option<(EventBus, String)>,
}

impl PublishTicket {
    pub fn seq(&self) -> i64 {
        self.seq
    }

    /// Configures a `SyncResetRequired` fallback if the async caller is dropped or cancelled
    /// between SQLite commit and `EventBus` publication.
    pub fn arm_cancel_reset(&mut self, bus: EventBus, core_id: String) {
        self.cancel_reset = Some((bus, core_id));
    }

    pub fn publish(mut self, bus: &EventBus, event: DomainEvent) {
        let mut state = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        state.in_flight.insert(self.seq, Some((bus.clone(), event)));
        self.completed = true;
        drain_ready_publish_queue(&mut state);
    }

    pub fn cancel(mut self) {
        let mut state = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        state.in_flight.remove(&self.seq);
        self.completed = true;
        drain_ready_publish_queue(&mut state);
    }
}

impl Drop for PublishTicket {
    fn drop(&mut self) {
        if self.completed {
            return;
        }
        let mut state = self.queue.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((bus, core_id)) = self.cancel_reset.take() {
            state.in_flight.insert(
                self.seq,
                Some((
                    bus,
                    DomainEvent::SyncResetRequired {
                        core_id,
                        reason: "session_publish_cancelled".into(),
                    },
                )),
            );
        } else {
            state.in_flight.remove(&self.seq);
        }
        drain_ready_publish_queue(&mut state);
    }
}

const EVENT_LOG_RING_LIMIT: i64 = 500;
const EVENT_LOG_PRUNE_INTERVAL: i64 = 50;
const DEFERRED_ORPHAN_CLEANUPS_META_KEY: &str = "deferred_orphan_cleanups";
const LEGACY_SHELVED_CHILD_SNAPSHOTS_META_KEY: &str = "shelved_child_snapshots";
pub const SUPPORTED_SCHEMA_VERSION: i64 = 3;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionEventLogPayload {
    pub row: StoredSessionRow,
    #[serde(default)]
    pub tracked_prs: Vec<TrackedPr>,
}

#[derive(Deserialize)]
struct LegacyPendingClosePane {
    terminal: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LegacySecondaryPaneSnapshot {
    #[serde(default)]
    agent: String,
    #[serde(default, alias = "sessionId")]
    transcript_id: String,
    #[serde(default, alias = "pendingSessionId")]
    pending_transcript_id: Option<String>,
    #[serde(default, alias = "sessionFile")]
    transcript_file: String,
    #[serde(default, alias = "sessionFileExists")]
    transcript_file_exists: bool,
    #[serde(default)]
    cwd: String,
    #[serde(default)]
    branch: Option<String>,
    #[serde(default)]
    title: String,
}

impl From<LegacySecondaryPaneSnapshot> for SecondaryPaneSnapshot {
    fn from(v: LegacySecondaryPaneSnapshot) -> Self {
        Self {
            agent: v.agent,
            transcript_id: v.transcript_id,
            pending_transcript_id: v.pending_transcript_id,
            transcript_file: v.transcript_file,
            transcript_file_exists: v.transcript_file_exists,
            cwd: v.cwd,
            branch: v.branch,
            title: v.title,
        }
    }
}

type FleetSettingsLoadResult = (Map<String, Value>, BTreeMap<String, FleetSettingEntry>);

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct DeferredOrphanCleanup {
    pub min_version: Option<u64>,
    pub core_id: Option<String>,
    pub tids: Vec<String>,
}
/// Push SHAs kept per tracked branch; enough to match a PR head after force-pushes and follow-up commits.
const PENDING_PR_MAX_SHAS: usize = 50;
const PUSH_SELECT: &str = "SELECT tab_id, repo, branch, shas_json, first_pushed_at, last_pushed_at, confirmed_at, waiting_sha FROM thread_pushes";
const THREAD_PR_SELECT: &str = "SELECT tab_id, repo, branch, number, state, url, title, is_draft, additions, deletions, checked_at, consumed_at, caused_settle_at FROM thread_prs ORDER BY tab_id, repo, branch, number";
/// Additive table (no `user_version` bump): replicated Fleet Common settings with `uhlc` LWW + tombstones.
const FLEET_SETTINGS_DDL: &str = "CREATE TABLE IF NOT EXISTS fleet_settings (
    key        TEXT PRIMARY KEY,
    value_json TEXT,
    hlc        TEXT NOT NULL,
    tombstone  INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
 );";
const WORKTREE_QUARANTINES_DDL: &str = "CREATE TABLE IF NOT EXISTS worktree_quarantines (
    quarantine_path TEXT PRIMARY KEY,
    original_path   TEXT NOT NULL,
    main_repo       TEXT NOT NULL,
    phase           TEXT NOT NULL,
    created_at      INTEGER NOT NULL
 );";

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WorktreeQuarantineRow {
    pub quarantine_path: String,
    pub original_path: String,
    pub main_repo: String,
    pub phase: String,
    pub created_at: i64,
}
/// Additive table (no `user_version` bump): durable 4-state handoff transfer journal.
const HANDOFF_TRANSFERS_DDL: &str = "CREATE TABLE IF NOT EXISTS handoff_transfers (
    id             TEXT PRIMARY KEY,
    src_tab_id     TEXT NOT NULL,
    src_machine    TEXT NOT NULL,
    target_machine TEXT NOT NULL,
    status         TEXT NOT NULL,
    stage_idx      INTEGER NOT NULL DEFAULT 0,
    updated_at_ms  INTEGER NOT NULL,
    transfer_json  TEXT NOT NULL
 );";
/// Additive tables (no `user_version` bump): the branches each session pushed, and every PR tracked for them.
const THREAD_PUSHES_DDL: &str = "CREATE TABLE IF NOT EXISTS thread_pushes (
    tab_id          TEXT NOT NULL REFERENCES sessions(tab_id) ON DELETE CASCADE,
    repo            TEXT NOT NULL,
    branch          TEXT NOT NULL,
    shas_json       TEXT NOT NULL DEFAULT '[]',
    first_pushed_at INTEGER NOT NULL,
    last_pushed_at  INTEGER NOT NULL,
    confirmed_at    INTEGER NOT NULL DEFAULT 0,
    waiting_sha     TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (tab_id, repo, branch)
);
CREATE TABLE IF NOT EXISTS thread_prs (
    tab_id           TEXT NOT NULL REFERENCES sessions(tab_id) ON DELETE CASCADE,
    repo             TEXT NOT NULL,
    branch           TEXT NOT NULL,
    number           INTEGER NOT NULL,
    state            TEXT NOT NULL,
    url              TEXT,
    title            TEXT NOT NULL DEFAULT '',
    is_draft         INTEGER NOT NULL DEFAULT 0,
    additions        INTEGER NOT NULL DEFAULT 0,
    deletions        INTEGER NOT NULL DEFAULT 0,
    checked_at       INTEGER NOT NULL DEFAULT 0,
    consumed_at      INTEGER NOT NULL DEFAULT 0,
    caused_settle_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (tab_id, repo, number)
);";

/// One branch a thread pushed, plus every pull request tracked for it.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(from = "TrackedBranchWire", into = "TrackedBranchWire")]
pub struct PendingPrRow {
    pub tab_id: String,
    /// `gh --repo` spec: `HOST/OWNER/REPO`.
    pub repo: String,
    pub branch: String,
    pub shas: Vec<String>,
    pub first_pushed_at: i64,
    pub last_pushed_at: i64,
    /// When a push waiting for its PR was first seen to succeed (its remote-tracking reflog entry); 0 while only
    /// the `pre-push` hook reported one. Git runs that hook before the update and for `--dry-run` too, so it alone
    /// does not show that this thread's work reached the remote.
    pub confirmed_at: i64,
    /// The latest pushed commit while no tracked PR is known to contain it; empty once one does.
    pub waiting_sha: String,
    pub prs: Vec<ThreadPr>,
}

/// [`PendingPrRow`] as a handoff sends it. Up to v0.22 a branch had one PR, in the `pr_*` fields and the ones around
/// them. Those versions reject a row, and with it the whole handoff, when one of these fields is missing, so they are
/// still sent. Rows of the old table are read through this too.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct TrackedBranchWire {
    tab_id: String,
    repo: String,
    branch: String,
    shas: Vec<String>,
    first_pushed_at: i64,
    last_pushed_at: i64,
    /// v0.21 does not send it.
    #[serde(default)]
    confirmed_at: i64,
    pr_number: Option<i64>,
    pr_state: Option<String>,
    pr_url: Option<String>,
    checked_at: i64,
    pr_title: String,
    pr_is_draft: bool,
    pr_additions: i64,
    pr_deletions: i64,
    consumed_at: i64,
    caused_settle_at: i64,
    #[serde(default)]
    waiting_sha: String,
    /// Absent up to v0.22.
    #[serde(default)]
    prs: Option<Vec<ThreadPr>>,
}

impl From<TrackedBranchWire> for PendingPrRow {
    fn from(w: TrackedBranchWire) -> Self {
        let (confirmed_at, waiting_sha, prs) = match w.prs {
            Some(prs) => (w.confirmed_at, w.waiting_sha, prs),
            None => {
                // v0.21 restarts a row without clearing a confirmation v0.22 left. One that is read late still
                // lies within the 10 minutes a push is kept; an older one belongs to an earlier push.
                let stale = w.confirmed_at + 600_000 < w.first_pushed_at;
                // The old row does not say whether its PR contains the latest commit, so unless that PR was
                // already used up, the commit waits until a lookup shows which PR does.
                let waiting = (w.consumed_at == 0).then(|| w.shas.last().cloned());
                let pr = w.pr_number.map(|number| ThreadPr {
                    number,
                    state: w.pr_state.unwrap_or_else(|| "OPEN".into()),
                    url: w.pr_url,
                    title: w.pr_title,
                    is_draft: w.pr_is_draft,
                    additions: w.pr_additions,
                    deletions: w.pr_deletions,
                    checked_at: w.checked_at,
                    consumed_at: w.consumed_at,
                    caused_settle_at: w.caused_settle_at,
                });
                (
                    if stale { 0 } else { w.confirmed_at },
                    waiting.flatten().unwrap_or_default(),
                    pr.into_iter().collect(),
                )
            }
        };
        PendingPrRow {
            tab_id: w.tab_id,
            repo: w.repo,
            branch: w.branch,
            shas: w.shas,
            first_pushed_at: w.first_pushed_at,
            last_pushed_at: w.last_pushed_at,
            confirmed_at,
            waiting_sha,
            prs,
        }
    }
}

impl From<PendingPrRow> for TrackedBranchWire {
    fn from(row: PendingPrRow) -> Self {
        // Up to v0.22 only this PR is known, so it must not let the thread settle early: an open one first, none
        // while a commit still waits for its PR, else one that has not been used up.
        let known = row
            .prs
            .iter()
            .filter(|p| !p.is_terminal() || !row.is_waiting())
            .max_by_key(|p| (!p.is_terminal(), !p.is_consumed(), p.number))
            .cloned();
        let pr_number = known.as_ref().map(|p| p.number);
        let pr_state = known.as_ref().map(|p| p.state.clone());
        let pr = known.unwrap_or_default();
        TrackedBranchWire {
            tab_id: row.tab_id,
            repo: row.repo,
            branch: row.branch,
            shas: row.shas,
            first_pushed_at: row.first_pushed_at,
            last_pushed_at: row.last_pushed_at,
            confirmed_at: row.confirmed_at,
            pr_number,
            pr_state,
            pr_url: pr.url,
            checked_at: pr.checked_at,
            pr_title: pr.title,
            pr_is_draft: pr.is_draft,
            pr_additions: pr.additions,
            pr_deletions: pr.deletions,
            consumed_at: pr.consumed_at,
            caused_settle_at: pr.caused_settle_at,
            waiting_sha: row.waiting_sha,
            prs: Some(row.prs),
        }
    }
}

/// A pull request tracked for one pushed branch.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ThreadPr {
    pub number: i64,
    pub state: String,
    pub url: Option<String>,
    pub title: String,
    pub is_draft: bool,
    pub additions: i64,
    pub deletions: i64,
    pub checked_at: i64,
    /// When this finished PR was used up for settling its thread (whether it settled it or the thread was already
    /// settled, pinned or snoozed); 0 while it has not, and again after a reopen. It stays listed, but a consumed
    /// PR never settles the thread again.
    pub consumed_at: i64,
    /// The `settled_at` of the settle this PR caused, written in the settle's own transaction; 0 if it caused
    /// none. Unlike `consumed_at` it survives a reopen, so the thread keeps naming what settled it.
    pub caused_settle_at: i64,
}

/// What a GitHub lookup found for one pushed branch.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct BranchLookup {
    /// PRs to start tracking, or whose details changed.
    pub prs: Vec<PrLookup>,
    /// One of the branch's PRs contains the waiting commit.
    pub covered: bool,
}

/// GitHub's current details of one pull request.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct PrLookup {
    pub number: i64,
    pub state: String,
    pub url: String,
    pub title: String,
    pub is_draft: bool,
    pub additions: i64,
    pub deletions: i64,
}

impl PendingPrRow {
    /// A pushed commit is not yet accounted for by any PR.
    pub fn is_waiting(&self) -> bool {
        !self.waiting_sha.is_empty()
    }

    fn add_sha(&mut self, sha: String) {
        if !self.shas.contains(&sha) {
            self.shas.push(sha);
            let excess = self.shas.len().saturating_sub(PENDING_PR_MAX_SHAS);
            self.shas.drain(..excess);
        }
    }
}

impl ThreadPr {
    pub fn is_consumed(&self) -> bool {
        self.consumed_at > 0
    }

    /// The PR reached a final state (merged or closed).
    pub fn is_terminal(&self) -> bool {
        matches!(self.state.as_str(), "MERGED" | "CLOSED")
    }
}

pub const DEFAULT_WORKTREE_CLEANUP_JSON: &str = r#"{
  "mode": "custom",
  "worktreeOnDelete": true,
  "worktreeOnClose": true,
  "worktreeOnMerge": false,
  "worktreeSettledAfterDays": null,
  "worktreeUnchanged": false,
  "worktreeKeepWhen": "uncommitted-changes"
}"#;

pub const DEFAULT_SNOOZE_PRESETS_JSON: &str = r#"[
  {"id":"p-1h","kind":"after","minutes":60},
  {"id":"p-4h","kind":"after","minutes":180},
  {"id":"p-18","kind":"at","day":"today","time":"18:00"},
  {"id":"p-tom","kind":"at","day":"tomorrow","time":"09:00"},
  {"id":"p-mon","kind":"at","day":"monday","time":"09:00"}
]"#;

#[derive(Debug, Error)]
pub enum StoreError {
    #[error("sqlite error: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    #[error("foreign key integrity error: {0}")]
    Integrity(String),
    #[error("unsupported database schema version {0} (max supported: 3)")]
    UnsupportedSchemaVersion(i64),
}

#[derive(Debug, Error)]
pub enum StoreMutationError {
    #[error(transparent)]
    Store(#[from] StoreError),
    #[error(transparent)]
    Domain(#[from] DomainError),
}

impl From<rusqlite::Error> for StoreMutationError {
    fn from(e: rusqlite::Error) -> Self {
        Self::Store(StoreError::Sqlite(e))
    }
}

impl From<serde_json::Error> for StoreMutationError {
    fn from(e: serde_json::Error) -> Self {
        Self::Store(StoreError::Json(e))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MutationPolicy {
    ExistingOnly,
    UpsertIfNotDeleted,
    CreateForce,
}

#[derive(Clone, Debug)]
pub struct ProjectTxContext {
    pub existing: Option<ProjectRecord>,
    pub is_deleted: bool,
    pub other_colors: Vec<String>,
    pub next_sort_order: i32,
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn default_synced_settings_map() -> Map<String, Value> {
    static BASE: OnceLock<Map<String, Value>> = OnceLock::new();
    BASE.get_or_init(|| {
        let mut m = Map::new();
        m.insert("sidebarAutoSettleOnMerge".into(), Value::Bool(true));
        m.insert("sidebarAutoSettleAfterDays".into(), json!(7));
        m.insert(
            "sidebarAutoSettleKeepPullRequests".into(),
            Value::Bool(false),
        );
        m.insert(
            "snoozePresets".into(),
            serde_json::from_str(DEFAULT_SNOOZE_PRESETS_JSON).unwrap_or(json!([])),
        );
        m.insert("snoozeWakePolicy".into(), json!("never"));
        m.insert("childAwaitMode".into(), json!("auto"));
        m.insert(
            "worktreeCleanup".into(),
            serde_json::from_str(DEFAULT_WORKTREE_CLEANUP_JSON).unwrap_or(json!({})),
        );
        m.insert("projectCleanupOverrides".into(), json!({}));
        m.insert("gitAutoFetchMinutes".into(), json!(15));
        m.insert("projectGitAutoFetchOverrides".into(), json!({}));
        m.insert("settledThreadCleanupAction".into(), json!("delete_thread"));
        m.insert("unloadSettledWhenIdle".into(), Value::Bool(true));
        m.insert("unloadGraceSeconds".into(), json!(10));
        m.insert("unloadSnoozedWhenIdle".into(), Value::Bool(false));
        m.insert("autoResumeOnUnsettle".into(), Value::Bool(true));
        m.insert("projectOrder".into(), json!([]));
        m.insert("prPollSeconds".into(), json!(60));
        m.insert("workingHysteresisMs".into(), json!(2000));
        m.insert("projectsBaseDir".into(), json!(""));
        m.insert("worktreeBaseDir".into(), json!(""));
        m.insert("scratchBaseDir".into(), json!(""));
        m.insert(
            "sessionHandoff".into(),
            Value::Object(default_session_handoff_map()),
        );
        m.insert("projectHandoffOverrides".into(), json!({}));
        m
    })
    .clone()
}

#[derive(Clone, Debug)]
pub struct CachedTables {
    pub head_seq: i64,
    pub projects: BTreeMap<String, ProjectRecord>,
    pub sessions: BTreeMap<String, SessionAggregate>,
    pub tracked_prs: BTreeMap<String, Vec<TrackedPr>>,
    pub settings: Value,
    pub settings_overrides: Map<String, Value>,
    pub fleet_settings: Map<String, Value>,
    pub git_cache: BTreeMap<String, GitInfoRecord>,
    pub pr_cache: BTreeMap<String, PrInfoRecord>,
    pub deleted_tabs: Vec<String>,
    pub deleted_projects: Vec<String>,
}

#[derive(Clone, Debug)]
pub enum CachedSyncOutcome {
    Delta {
        head_seq: i64,
        events: Vec<EventLogEntry>,
    },
    FullSnapshotRequired {
        tables: Arc<CachedTables>,
    },
}

#[derive(Default)]
struct StoreReadCache {
    head_seq: i64,
    events: VecDeque<EventLogEntry>,
    cached_tables: Option<Arc<CachedTables>>,
    git_checked_at: HashMap<String, i64>,
    pr_checked_at: HashMap<String, i64>,
    write_epoch: u64,
}

impl StoreReadCache {
    fn push_event(&mut self, ev: EventLogEntry) {
        self.head_seq = self.head_seq.max(ev.seq);
        if ev.kind == "upsert_git_cache" {
            self.git_checked_at.remove(&ev.entity_id);
        } else if ev.kind == "upsert_pr_cache" {
            self.pr_checked_at.remove(&ev.entity_id);
        }
        self.events.push_back(ev);
        while self.events.len() > EVENT_LOG_RING_LIMIT as usize {
            self.events.pop_front();
        }
        self.cached_tables = None;
        self.write_epoch = self.write_epoch.wrapping_add(1);
    }

    fn invalidate_tables(&mut self) {
        self.cached_tables = None;
        self.write_epoch = self.write_epoch.wrapping_add(1);
    }

    fn update_git_checked_at_in_place(&mut self, key: &str, checked_at: i64) {
        self.git_checked_at
            .entry(key.to_string())
            .and_modify(|cur| *cur = (*cur).max(checked_at))
            .or_insert(checked_at);
        if let Some(ref mut arc) = self.cached_tables
            && let Some(ent) = arc.git_cache.get(key)
            && checked_at > ent.checked_at
            && let Some(m_ent) = Arc::make_mut(arc).git_cache.get_mut(key)
        {
            m_ent.checked_at = checked_at;
        }
    }

    fn update_pr_checked_at_in_place(&mut self, key: &str, checked_at: i64) {
        self.pr_checked_at
            .entry(key.to_string())
            .and_modify(|cur| *cur = (*cur).max(checked_at))
            .or_insert(checked_at);
        if let Some(ref mut arc) = self.cached_tables
            && let Some(ent) = arc.pr_cache.get(key)
            && checked_at > ent.checked_at
            && let Some(m_ent) = Arc::make_mut(arc).pr_cache.get_mut(key)
        {
            m_ent.checked_at = checked_at;
        }
    }
}

#[inline]
fn parse_json_vec_or_empty<T: serde::de::DeserializeOwned>(s: &str) -> Vec<T> {
    if s.is_empty() || s == "[]" {
        Vec::new()
    } else {
        serde_json::from_str(s).unwrap_or_default()
    }
}

/// A version of the herdr-app document. Only versions of the same Core can be compared.
#[derive(Clone, Copy, Debug)]
pub struct DocRevision<'a> {
    pub core_id: Option<&'a str>,
    pub version: u64,
}

/// herdr-app makes the id of a tab from this and the address of the terminal that it adopted.
pub const ADOPTED_TAB_PREFIX: &str = "adopt:tb:";

/// What [`Store::observe_layout`] found out about the stored sessions.
#[derive(Debug, Default)]
pub struct LayoutSurvey {
    /// Sessions last seen in another layout: if their tab is missing now, nobody closed it.
    pub earlier: HashSet<String>,
    /// The `earlier` ones whose tab id names a terminal that is gone, of another Core. The same id can
    /// mean a new terminal now.
    pub foreign_terminal_ids: Vec<String>,
}

pub struct Store {
    conn: Mutex<Connection>,
    cache: RwLock<StoreReadCache>,
    hlc: HLC,
    publish_queue: Arc<Mutex<PublishQueueState>>,
    startup_reclaim_terminals: Mutex<Vec<String>>,
    has_deferred_orphan_cleanups: AtomicBool,
}

fn build_fleet_hlc() -> HLC {
    HLCBuilder::new()
        .with_max_delta(Duration::from_secs(3600))
        .build()
}

impl Store {
    fn conn_lock(&self) -> MutexGuard<'_, Connection> {
        self.conn.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn cache_read(&self) -> RwLockReadGuard<'_, StoreReadCache> {
        self.cache.read().unwrap_or_else(|e| e.into_inner())
    }

    fn cache_write(&self) -> RwLockWriteGuard<'_, StoreReadCache> {
        self.cache.write().unwrap_or_else(|e| e.into_inner())
    }

    pub fn write_epoch(&self) -> u64 {
        self.cache_read().write_epoch
    }

    pub fn take_startup_reclaim_terminals(&self) -> Vec<String> {
        std::mem::take(
            &mut *self
                .startup_reclaim_terminals
                .lock()
                .unwrap_or_else(|e| e.into_inner()),
        )
    }

    fn lock_timed(&self) -> (std::sync::MutexGuard<'_, Connection>, i64) {
        let t0 = Instant::now();
        let guard = self.conn_lock();
        let wait_us = t0.elapsed().as_micros().min(i64::MAX as u128) as i64;
        (guard, wait_us)
    }

    pub fn open(db_path: &Path) -> Result<Self, StoreError> {
        if let Some(parent) = db_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let conn = Connection::open(db_path)?;
        conn.set_prepared_statement_cache_capacity(128);
        // Switch legacy NONE auto_vacuum DBs to INCREMENTAL once on upgrade so deleted event_log/cache
        // pages can actually be returned to the OS without waiting for manual offline VACUUM.
        let av_mode: i64 = conn
            .query_row("PRAGMA auto_vacuum;", [], |r| r.get(0))
            .unwrap_or(0);
        if av_mode == 0 {
            let _ = conn.execute_batch("PRAGMA auto_vacuum = INCREMENTAL; VACUUM;");
        }
        // Disable foreign_keys during schema migration so dropping/rebuilding legacy tables
        // NEVER cascades deletions onto snapshots or pending PRs. Re-enabled + checked immediately below.
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA wal_autocheckpoint = 256;
             PRAGMA journal_size_limit = 2097152;
             PRAGMA synchronous = NORMAL;
             PRAGMA temp_store = MEMORY;
             PRAGMA cache_size = -8000;
             PRAGMA foreign_keys = OFF;
             PRAGMA busy_timeout = 5000;",
        )?;
        let store = Self {
            conn: Mutex::new(conn),
            cache: RwLock::new(StoreReadCache::default()),
            hlc: build_fleet_hlc(),
            publish_queue: Arc::new(Mutex::new(PublishQueueState::default())),
            startup_reclaim_terminals: Mutex::new(Vec::new()),
            has_deferred_orphan_cleanups: AtomicBool::new(false),
        };
        store.init_schema(Some(db_path))?;
        store.seed_hlc_from_fleet()?;
        {
            let c = store.conn_lock();
            c.execute_batch("PRAGMA foreign_keys = ON;")?;
            Self::verify_foreign_keys(&c)?;
            // Rows written before Fleet Common existed, or before overrides were kept sparse.
            Self::prune_redundant_overrides(&c, now_ms())?;
        }
        store.hydrate_cache()?;
        Ok(store)
    }

    #[cfg(test)]
    pub fn open_in_memory() -> Result<Self, StoreError> {
        let conn = Connection::open_in_memory()?;
        conn.set_prepared_statement_cache_capacity(128);
        conn.execute_batch("PRAGMA foreign_keys = OFF;")?;
        let store = Self {
            conn: Mutex::new(conn),
            cache: RwLock::new(StoreReadCache::default()),
            hlc: build_fleet_hlc(),
            publish_queue: Arc::new(Mutex::new(PublishQueueState::default())),
            startup_reclaim_terminals: Mutex::new(Vec::new()),
            has_deferred_orphan_cleanups: AtomicBool::new(false),
        };
        store.init_schema(None)?;
        store.seed_hlc_from_fleet()?;
        {
            let c = store.conn_lock();
            c.execute_batch("PRAGMA foreign_keys = ON;")?;
            Self::verify_foreign_keys(&c)?;
        }
        store.hydrate_cache()?;
        Ok(store)
    }

    fn verify_foreign_keys(conn: &Connection) -> Result<(), StoreError> {
        let mut stmt = conn.prepare("PRAGMA foreign_key_check")?;
        let mut rows = stmt.query([])?;
        if let Some(r) = rows.next()? {
            let tbl: String = r.get(0)?;
            let rowid: i64 = r.get(1)?;
            return Err(StoreError::Integrity(format!(
                "foreign key violation in {} rowid={}",
                tbl, rowid
            )));
        }
        Ok(())
    }

    fn hydrate_cache(&self) -> Result<(), StoreError> {
        let conn = self.conn_lock();
        let head_seq = Self::head_seq_conn(&conn)?;
        let min_keep_seq = head_seq - EVENT_LOG_RING_LIMIT;
        let mut stmt = conn.prepare_cached(
            "SELECT seq, kind, entity_id, payload_json, created_at
             FROM event_log WHERE seq > ?1 ORDER BY seq ASC",
        )?;
        let rows = stmt.query_map(params![min_keep_seq], |r| {
            let pjson: String = r.get(3)?;
            let payload: Value = serde_json::from_str(&pjson).unwrap_or(Value::Null);
            Ok(EventLogEntry {
                seq: r.get(0)?,
                kind: r.get(1)?,
                entity_id: r.get(2)?,
                payload,
                created_at: r.get(4)?,
            })
        })?;
        let mut events = VecDeque::new();
        for row in rows {
            events.push_back(row?);
        }
        let deferred = Self::load_deferred_orphan_cleanups_conn(&conn)?;
        self.has_deferred_orphan_cleanups
            .store(!deferred.is_empty(), Ordering::Release);
        let mut cache = self.cache_write();
        cache.head_seq = head_seq;
        cache.events = events;
        cache.cached_tables = None;
        cache.write_epoch = 0;
        Ok(())
    }

    fn table_exists(conn: &Connection, table: &str) -> Result<bool, StoreError> {
        Ok(conn
            .query_row(
                "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1",
                params![table],
                |_| Ok(()),
            )
            .optional()?
            .is_some())
    }

    fn table_has_column(conn: &Connection, table: &str, col: &str) -> Result<bool, StoreError> {
        if !Self::table_exists(conn, table)? {
            return Ok(false);
        }
        if !table
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
        {
            return Err(StoreError::Integrity(format!(
                "invalid SQLite table identifier: {table}"
            )));
        }
        let sql = format!("PRAGMA table_info(\"{table}\")");
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(1))?;
        for row in rows {
            if row? == col {
                return Ok(true);
            }
        }
        Ok(false)
    }

    fn backup_v2_db_before_upgrade(db_path: Option<&Path>) -> Result<(), StoreError> {
        let Some(src) = db_path else {
            return Ok(());
        };
        if !src.is_file() {
            return Ok(());
        }
        let bak_path = PathBuf::from(format!("{}.v2.bak", src.display()));
        if bak_path.exists() {
            return Ok(());
        }
        let pid = std::process::id();
        let tmp_path = PathBuf::from(format!("{}.v2.bak.tmp.{pid}", src.display()));
        let bytes = fs::read(src)?;
        let mut opts = OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp_path)?;
        f.write_all(&bytes)?;
        f.sync_all()?;
        drop(f);
        match fs::hard_link(&tmp_path, &bak_path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => {
                let _ = fs::remove_file(&tmp_path);
                return Err(StoreError::Io(e));
            }
        }
        let _ = fs::remove_file(&tmp_path);
        Ok(())
    }

    fn collect_pending_close_terminal_ids(
        conn: &Connection,
        reclaim_tids: &mut Vec<String>,
    ) -> Result<(), StoreError> {
        if !Self::table_exists(conn, "threads")?
            || !Self::table_has_column(conn, "threads", "pending_close_panes_json")?
        {
            return Ok(());
        }
        let mut stmt = conn.prepare(
            "SELECT pending_close_panes_json FROM threads
             WHERE pending_close_panes_json IS NOT NULL
               AND pending_close_panes_json != ''
               AND pending_close_panes_json != '[]'",
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        for raw_res in rows {
            let raw = raw_res?;
            let panes: Vec<LegacyPendingClosePane> = parse_json_vec_or_empty(&raw);
            for p in panes {
                let tid = p.terminal.as_deref().unwrap_or("").trim();
                if !tid.is_empty() && !reclaim_tids.iter().any(|x| x == tid) {
                    reclaim_tids.push(tid.to_string());
                }
            }
        }
        Ok(())
    }

    fn read_legacy_threads_for_v3_upgrade(
        tx: &rusqlite::Transaction<'_>,
        baselines: &HashMap<String, BTreeMap<String, String>>,
    ) -> Result<(Vec<SessionAggregate>, Vec<SessionSnapshot>), StoreError> {
        let has_v1_cols = Self::table_has_column(tx, "threads", "shelf_state")?;
        let has_live_cols = Self::table_has_column(tx, "threads", "live_agent")?;
        let has_turn_starts = Self::table_has_column(tx, "threads", "turn_starts")?;

        let select_threads = match (has_v1_cols, has_live_cols, has_turn_starts) {
            (true, true, true) => {
                "SELECT tab_id, space_id, title, title_source, last_seen_tab_name, jsonl_title, jsonl_title_checked_at,
                        session_discovery_checked_at, created_at, updated_at, last_activity_at, last_status,
                        working_since, working_left_at, settled, settled_at, settled_reason,
                        snoozed_until, snoozed_at, woke_from_snooze, pinned_at, archived_at,
                        seen_turn, last_turn, unread, unloaded, unloaded_at,
                        settled_active_anchor, status_kind, status_msg, status_progress, last_known_agent, revision,
                        live_agent, live_session_id, live_session_file, agent_started_at_ms, turn_starts
                 FROM threads"
            }
            (true, true, false) => {
                "SELECT tab_id, space_id, title, title_source, last_seen_tab_name, jsonl_title, jsonl_title_checked_at,
                        session_discovery_checked_at, created_at, updated_at, last_activity_at, last_status,
                        working_since, working_left_at, settled, settled_at, settled_reason,
                        snoozed_until, snoozed_at, woke_from_snooze, pinned_at, archived_at,
                        seen_turn, last_turn, unread, unloaded, unloaded_at,
                        settled_active_anchor, status_kind, status_msg, status_progress, last_known_agent, revision,
                        live_agent, live_session_id, live_session_file, agent_started_at_ms, 0
                 FROM threads"
            }
            (true, false, _) => {
                "SELECT tab_id, space_id, title, title_source, last_seen_tab_name, jsonl_title, jsonl_title_checked_at,
                        session_discovery_checked_at, created_at, updated_at, last_activity_at, last_status,
                        working_since, working_left_at, settled, settled_at, settled_reason,
                        snoozed_until, snoozed_at, woke_from_snooze, pinned_at, archived_at,
                        seen_turn, last_turn, unread, unloaded, unloaded_at,
                        settled_active_anchor, status_kind, status_msg, status_progress, last_known_agent, revision,
                        NULL, NULL, NULL, NULL, 0
                 FROM threads"
            }
            (false, _, _) => {
                "SELECT tab_id, space_id, title, title_source, last_seen_tab_name, jsonl_title, jsonl_title_checked_at,
                        session_discovery_checked_at, created_at, updated_at, last_activity_at, last_status,
                        working_since, working_left_at, settled, settled_at, settled_reason,
                        snoozed_until, snoozed_at, woke_from_snooze, pinned_at, archived_at,
                        seen_turn, last_turn, unread, unloaded, unloaded_at,
                        NULL, NULL, NULL, NULL, NULL, 0,
                        NULL, NULL, NULL, NULL, 0
                 FROM threads"
            }
        };

        let mut snapshots = Vec::new();
        if Self::table_exists(tx, "thread_snapshots")? {
            let has_secondary =
                Self::table_has_column(tx, "thread_snapshots", "secondary_panes_json")?;
            let has_layout = Self::table_has_column(tx, "thread_snapshots", "pane_layout_json")?;
            let has_pending = Self::table_has_column(tx, "thread_snapshots", "pending_session_id")?;
            let snap_sql = format!(
                "SELECT tab_id, agent, session_id, session_file, session_file_exists, cwd, branch, is_scratch, title, preview_lines_json, captured_at, {}, {}, {} FROM thread_snapshots",
                if has_secondary {
                    "secondary_panes_json"
                } else {
                    "'[]'"
                },
                if has_layout {
                    "pane_layout_json"
                } else {
                    "NULL"
                },
                if has_pending {
                    "pending_session_id"
                } else {
                    "NULL"
                },
            );
            let mut sstmt = tx.prepare(&snap_sql)?;
            let srows = sstmt.query_map([], Self::row_to_legacy_session_snapshot)?;
            for sr in srows {
                snapshots.push(sr?);
            }
        }
        let mut snap_by_tab: HashMap<String, SessionSnapshot> = snapshots
            .iter()
            .map(|s| (s.tab_id.clone(), s.clone()))
            .collect();

        let mut sessions = Vec::new();
        let mut tstmt = tx.prepare(select_threads)?;
        let rows = tstmt.query_map([], |r| {
            let tab_id: String = r.get(0)?;
            let updated_at: i64 = r.get(9)?;
            let settled_int: i64 = r.get(14)?;
            let settled_at: Option<i64> = r.get(15)?;
            let settled_reason: Option<String> = r.get(16)?;
            let snoozed_until: Option<i64> = r.get(17)?;
            let snoozed_at: Option<i64> = r.get(18)?;
            let woke_int: i64 = r.get(19)?;
            let pinned_at: Option<i64> = r.get(20)?;
            let archived_at: Option<i64> = r.get(21)?;
            let seen_turn: i64 = r.get(22)?;
            let last_turn: i64 = r.get(23)?;
            let unread_int: i64 = r.get(24)?;
            let unloaded_int: i64 = r.get(25)?;
            let unloaded_at: Option<i64> = r.get(26)?;
            let settled_active_anchor: Option<String> = r.get(27)?;
            let progress_raw: Option<i64> = r.get(30)?;

            let shelf_state = if archived_at.is_some() {
                "archived"
            } else if snoozed_until.is_some() {
                "snoozed"
            } else if settled_int != 0 {
                "settled"
            } else if pinned_at.is_some() {
                "pinned"
            } else {
                "active"
            };

            let (
                norm_pinned,
                norm_settled_at,
                norm_settled_reason,
                norm_anchor,
                norm_snoozed_at,
                norm_snoozed_until,
                norm_archived_at,
                child_baseline,
            ) = match shelf_state {
                "archived" => (
                    None,
                    settled_at.or(archived_at).or(Some(updated_at)),
                    settled_reason
                        .filter(|s| !s.trim().is_empty())
                        .or_else(|| Some("manual".to_string())),
                    None,
                    None,
                    None,
                    archived_at.or(Some(updated_at)),
                    None,
                ),
                "snoozed" => (
                    None,
                    None,
                    None,
                    settled_active_anchor,
                    snoozed_at.or(Some(updated_at)),
                    snoozed_until,
                    None,
                    baselines.get(&tab_id).filter(|m| !m.is_empty()).cloned(),
                ),
                "settled" => (
                    None,
                    settled_at.or(Some(updated_at)),
                    settled_reason
                        .filter(|s| !s.trim().is_empty())
                        .or_else(|| Some("manual".to_string())),
                    settled_active_anchor,
                    None,
                    None,
                    None,
                    baselines.get(&tab_id).filter(|m| !m.is_empty()).cloned(),
                ),
                "pinned" => (pinned_at, None, None, None, None, None, None, None),
                _ => (None, None, None, None, None, None, None, None),
            };

            let wake = if shelf_state == "active" && woke_int != 0 {
                Some(WakeSignal {
                    seq: 1,
                    origin: WakeOrigin::TimerExpired {
                        snoozed_at: snoozed_at.unwrap_or(updated_at),
                        until_ms: snoozed_until.unwrap_or(updated_at),
                    },
                    woke_at_ms: updated_at,
                    awaiting_restore_settle: false,
                    restore_grace_until_ms: None,
                })
            } else {
                None
            };
            let next_wake_seq = if wake.is_some() { 2 } else { 1 };

            let (unread, adj_seen_turn) = match shelf_state {
                "settled" | "archived" => (false, seen_turn.max(last_turn)),
                _ => (unread_int != 0, seen_turn),
            };

            Ok(StoredSessionRow {
                id: tab_id,
                space_id: r.get(1)?,
                workspace_folder: String::new(),
                title: r.get(2)?,
                title_source: r.get(3)?,
                last_seen_tab_name: r.get(4)?,
                jsonl_title: r.get(5)?,
                jsonl_title_checked_at: r.get(6)?,
                session_discovery_checked_at: r.get(7)?,
                created_at: r.get(8)?,
                updated_at,
                last_activity_at: r.get(10)?,
                shelf_state: shelf_state.to_string(),
                activated_at: None,
                pinned_at: norm_pinned,
                settled_at: norm_settled_at,
                settled_reason: norm_settled_reason,
                settled_active_anchor: norm_anchor,
                snoozed_at: norm_snoozed_at,
                snoozed_until: norm_snoozed_until,
                archived_at: norm_archived_at,
                child_baseline,
                dormant: unloaded_int != 0,
                unloaded_at: if unloaded_int != 0 {
                    unloaded_at.or(Some(updated_at))
                } else {
                    None
                },
                last_status: r.get(11)?,
                working_since: r.get(12)?,
                working_left_at: r.get(13)?,
                awaiting_children_since: None,
                status_kind: r.get(28)?,
                status_msg: r.get(29)?,
                status_progress: progress_raw.and_then(|v| u8::try_from(v.clamp(0, 100)).ok()),
                wake,
                next_wake_seq,
                unread,
                seen_turn: adj_seen_turn,
                last_turn,
                turn_starts: r.get(37)?,
                snapshot: None,
                last_known_agent: r.get(31)?,
                live_agent: r.get(33)?,
                transcript_id: r.get(34)?,
                transcript_file: r.get(35)?,
                agent_started_at_ms: r.get(36)?,
                handoff_lineage: None,
                handoff_banner: None,
                revision: r.get(32)?,
            })
        })?;
        for row_res in rows {
            let mut row = row_res?;
            row.snapshot = snap_by_tab.remove(&row.id);
            if row.workspace_folder.is_empty()
                && let Some(ref snap) = row.snapshot
            {
                let cwd = snap.cwd.trim();
                if !cwd.is_empty() {
                    row.workspace_folder = cwd.to_string();
                }
            }
            sessions.push(SessionAggregate::from_persisted_row(row));
        }
        Ok((sessions, snapshots))
    }

    fn init_schema(&self, db_path: Option<&Path>) -> Result<(), StoreError> {
        const SESSIONS_V3_DDL: &str = "
            CREATE TABLE IF NOT EXISTS sessions (
                tab_id                        TEXT PRIMARY KEY,
                space_id                      TEXT NOT NULL DEFAULT '',
                title                         TEXT NOT NULL,
                title_source                  TEXT NOT NULL DEFAULT 'auto',
                last_seen_tab_name            TEXT NOT NULL DEFAULT '',
                jsonl_title                   TEXT NOT NULL DEFAULT '',
                jsonl_title_checked_at        INTEGER NOT NULL DEFAULT 0,
                session_discovery_checked_at  INTEGER NOT NULL DEFAULT 0,
                created_at                    INTEGER NOT NULL,
                updated_at                    INTEGER NOT NULL,
                last_activity_at              INTEGER NOT NULL,
                shelf_state                   TEXT NOT NULL DEFAULT 'active'
                    CHECK (shelf_state IN ('active', 'pinned', 'snoozed', 'settled', 'archived')),
                pinned_at                     INTEGER,
                settled_at                    INTEGER,
                settled_reason                TEXT,
                settled_active_anchor         TEXT,
                snoozed_at                    INTEGER,
                snoozed_until                 INTEGER,
                archived_at                   INTEGER,
                child_baseline_json           TEXT,
                dormant                       INTEGER NOT NULL DEFAULT 0 CHECK (dormant IN (0, 1)),
                unloaded_at                   INTEGER,
                last_status                   TEXT NOT NULL DEFAULT 'idle',
                working_since                 INTEGER,
                working_left_at               INTEGER,
                awaiting_children_since       INTEGER,
                status_kind                   TEXT,
                status_msg                    TEXT,
                status_progress               INTEGER,
                wake_seq                      INTEGER,
                wake_origin_json              TEXT,
                wake_at_ms                    INTEGER,
                wake_awaiting_restore_settle  INTEGER NOT NULL DEFAULT 0 CHECK (wake_awaiting_restore_settle IN (0, 1)),
                wake_restore_grace_until_ms   INTEGER,
                next_wake_seq                 INTEGER NOT NULL DEFAULT 1,
                unread                        INTEGER NOT NULL DEFAULT 0 CHECK (unread IN (0, 1)),
                seen_turn                     INTEGER NOT NULL DEFAULT 0,
                last_turn                     INTEGER NOT NULL DEFAULT 0,
                turn_starts                   INTEGER NOT NULL DEFAULT 0,
                last_known_agent              TEXT,
                live_agent                    TEXT,
                transcript_id                 TEXT,
                transcript_file               TEXT,
                agent_started_at_ms           INTEGER,
                handoff_lineage_json          TEXT,
                handoff_banner_json           TEXT,
                revision                      INTEGER NOT NULL DEFAULT 0,
                workspace_folder              TEXT NOT NULL DEFAULT '',
                activated_at                  INTEGER,
                layout_doc                    INTEGER,
                layout_core_id                TEXT,
                CHECK (
                    (shelf_state = 'active'   AND pinned_at IS NULL AND settled_at IS NULL AND snoozed_until IS NULL AND archived_at IS NULL AND child_baseline_json IS NULL) OR
                    (shelf_state = 'pinned'   AND pinned_at IS NOT NULL AND settled_at IS NULL AND snoozed_until IS NULL AND archived_at IS NULL AND child_baseline_json IS NULL AND wake_seq IS NULL) OR
                    (shelf_state = 'settled'  AND settled_at IS NOT NULL AND pinned_at IS NULL AND snoozed_until IS NULL AND archived_at IS NULL AND wake_seq IS NULL) OR
                    (shelf_state = 'snoozed'  AND snoozed_until IS NOT NULL AND pinned_at IS NULL AND settled_at IS NULL AND archived_at IS NULL AND wake_seq IS NULL) OR
                    (shelf_state = 'archived' AND archived_at IS NOT NULL AND settled_at IS NOT NULL AND pinned_at IS NULL AND snoozed_until IS NULL AND wake_seq IS NULL AND child_baseline_json IS NULL)
                ),
                CHECK (
                    (wake_seq IS NULL AND wake_origin_json IS NULL AND wake_at_ms IS NULL AND wake_awaiting_restore_settle = 0 AND wake_restore_grace_until_ms IS NULL) OR
                    (wake_seq IS NOT NULL AND wake_origin_json IS NOT NULL AND wake_at_ms IS NOT NULL)
                )
            );
            CREATE TABLE IF NOT EXISTS session_snapshots (
                tab_id                   TEXT PRIMARY KEY REFERENCES sessions(tab_id) ON DELETE CASCADE,
                agent                    TEXT NOT NULL,
                transcript_id            TEXT NOT NULL DEFAULT '',
                pending_transcript_id    TEXT,
                transcript_file          TEXT NOT NULL DEFAULT '',
                transcript_file_exists   INTEGER NOT NULL DEFAULT 0,
                cwd                      TEXT NOT NULL DEFAULT '',
                branch                   TEXT,
                is_scratch               INTEGER NOT NULL DEFAULT 0,
                title                    TEXT NOT NULL DEFAULT '',
                preview_lines_json       TEXT NOT NULL DEFAULT '[]',
                captured_at              INTEGER NOT NULL,
                secondary_panes_json     TEXT NOT NULL DEFAULT '[]',
                pane_layout_json         TEXT
            );";

        let mut conn = self.conn_lock();
        let user_version: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if user_version > SUPPORTED_SCHEMA_VERSION {
            return Err(StoreError::UnsupportedSchemaVersion(user_version));
        }

        let sessions_exists = Self::table_exists(&conn, "sessions")?;
        let threads_exists = Self::table_exists(&conn, "threads")?;

        if !sessions_exists && !threads_exists {
            conn.execute_batch(&format!(
                "CREATE TABLE IF NOT EXISTS meta (
                    key   TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                 );

                 CREATE TABLE IF NOT EXISTS projects (
                    key                TEXT PRIMARY KEY,
                    folder             TEXT NOT NULL,
                    name               TEXT NOT NULL,
                    custom_name        INTEGER NOT NULL DEFAULT 0,
                    color              TEXT,
                    custom_color       INTEGER NOT NULL DEFAULT 0,
                    favicon_path       TEXT NOT NULL DEFAULT '',
                    favicon_checked_at INTEGER NOT NULL DEFAULT 0,
                    icon               TEXT,
                    sort_order         INTEGER NOT NULL DEFAULT 0,
                    created_at         INTEGER NOT NULL,
                    updated_at         INTEGER NOT NULL,
                    archived_at        INTEGER
                 );

                 {SESSIONS_V3_DDL}

                 CREATE TABLE IF NOT EXISTS machine_settings (
                    key        TEXT PRIMARY KEY,
                    value_json TEXT NOT NULL,
                    updated_at INTEGER NOT NULL
                 );

                 CREATE TABLE IF NOT EXISTS git_cache (
                    cwd            TEXT PRIMARY KEY,
                    checked_at     INTEGER NOT NULL,
                    is_git         INTEGER NOT NULL DEFAULT 0,
                    root           TEXT NOT NULL DEFAULT '',
                    common_dir     TEXT,
                    branch         TEXT,
                    is_worktree    INTEGER NOT NULL DEFAULT 0,
                    dirty          INTEGER NOT NULL DEFAULT 0,
                    ahead_count    INTEGER NOT NULL DEFAULT 0,
                    ahead_known    INTEGER NOT NULL DEFAULT 0,
                    canonical_cwd  TEXT,
                    repo_identity  TEXT,
                    remote_url     TEXT,
                    remote_forge   TEXT,
                    remote_slug    TEXT,
                    default_branch TEXT
                 );

                 CREATE TABLE IF NOT EXISTS pr_cache (
                    root          TEXT NOT NULL,
                    branch        TEXT NOT NULL,
                    checked_at    INTEGER NOT NULL,
                    none          INTEGER NOT NULL DEFAULT 1,
                    number        INTEGER,
                    title         TEXT,
                    url           TEXT,
                    state         TEXT,
                    is_draft      INTEGER,
                    head_ref_name TEXT,
                    base_ref_name TEXT,
                    additions     INTEGER,
                    deletions     INTEGER,
                    PRIMARY KEY (root, branch)
                 );

                 CREATE TABLE IF NOT EXISTS event_log (
                    seq          INTEGER PRIMARY KEY,
                    kind         TEXT NOT NULL,
                    entity_id    TEXT NOT NULL,
                    payload_json TEXT NOT NULL,
                    created_at   INTEGER NOT NULL
                 );

                 CREATE TABLE IF NOT EXISTS deleted_tabs (
                    tab_id      TEXT PRIMARY KEY,
                    deleted_at  INTEGER NOT NULL,
                    doc_version INTEGER,
                    doc_core_id TEXT
                 );

                 CREATE TABLE IF NOT EXISTS deleted_projects (
                    key        TEXT PRIMARY KEY,
                    deleted_at INTEGER NOT NULL
                 );

                 {THREAD_PUSHES_DDL}
                 {FLEET_SETTINGS_DDL}
                 {WORKTREE_QUARANTINES_DDL}
                 {HANDOFF_TRANSFERS_DDL}

                 INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '3');
                 PRAGMA user_version = 3;"
            ))?;
            return Ok(());
        }

        let mut reclaim_tids: Vec<String> = Vec::new();
        Self::collect_pending_close_terminal_ids(&conn, &mut reclaim_tids)?;

        if user_version < SUPPORTED_SCHEMA_VERSION && threads_exists {
            conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")?;
            Self::backup_v2_db_before_upgrade(db_path)?;

            let has_ahead_known = Self::table_has_column(&conn, "git_cache", "ahead_known")?;
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS deleted_projects (
                    key        TEXT PRIMARY KEY,
                    deleted_at INTEGER NOT NULL
                 );",
            )?;
            if !has_ahead_known {
                tx.execute_batch(
                    "ALTER TABLE git_cache ADD COLUMN ahead_known INTEGER NOT NULL DEFAULT 0;",
                )?;
            }
            if !Self::table_has_column(&tx, "git_cache", "canonical_cwd")? {
                tx.execute_batch("ALTER TABLE git_cache ADD COLUMN canonical_cwd TEXT;")?;
            }
            for col in [
                "repo_identity",
                "remote_url",
                "remote_forge",
                "remote_slug",
                "default_branch",
            ] {
                if !Self::table_has_column(&tx, "git_cache", col)? {
                    tx.execute_batch(&format!("ALTER TABLE git_cache ADD COLUMN {col} TEXT;"))?;
                }
            }
            if !Self::table_has_column(&tx, "projects", "icon")? {
                tx.execute_batch("ALTER TABLE projects ADD COLUMN icon TEXT;")?;
            }

            // Normalize legacy machine_settings
            let settings_rows: Vec<(String, String)> = {
                let mut sstmt = tx.prepare("SELECT key, value_json FROM machine_settings")?;
                let rows = sstmt
                    .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?;
                let mut out = Vec::new();
                for row in rows {
                    out.push(row?);
                }
                out
            };
            for (k, vj) in settings_rows {
                let parsed = serde_json::from_str::<Value>(&vj).ok();
                let normalized = parsed
                    .as_ref()
                    .and_then(|v| normalize_stored_setting_entry(&k, v.clone()));
                match (parsed, normalized) {
                    (Some(orig), Some(norm)) => {
                        if orig != norm {
                            let norm_json = serde_json::to_string(&norm)?;
                            tx.execute(
                                "UPDATE machine_settings SET value_json = ?2 WHERE key = ?1",
                                params![k, norm_json],
                            )?;
                        }
                    }
                    _ => {
                        tx.execute("DELETE FROM machine_settings WHERE key = ?1", params![k])?;
                    }
                }
            }

            let raw_baselines: Option<String> = tx
                .query_row(
                    "SELECT value FROM meta WHERE key = ?1",
                    params![LEGACY_SHELVED_CHILD_SNAPSHOTS_META_KEY],
                    |r| r.get(0),
                )
                .optional()?;
            let baselines: HashMap<String, BTreeMap<String, String>> = raw_baselines
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_default();

            let (migrated_sessions, migrated_snapshots) =
                Self::read_legacy_threads_for_v3_upgrade(&tx, &baselines)?;
            let migrated_ids: HashSet<String> = migrated_sessions
                .iter()
                .map(|s| s.id().to_string())
                .collect();

            tx.execute_batch(
                "DROP TABLE IF EXISTS sessions;
                 DROP TABLE IF EXISTS session_snapshots;",
            )?;
            tx.execute_batch(SESSIONS_V3_DDL)?;
            for agg in &migrated_sessions {
                Self::write_session_row_tx(&tx, agg)?;
            }
            for snap in &migrated_snapshots {
                if migrated_ids.contains(&snap.tab_id) {
                    Self::write_session_snapshot_tx(&tx, &snap.tab_id, snap)?;
                }
            }

            tx.execute_batch(THREAD_PUSHES_DDL)?;
            Self::migrate_pending_prs(&tx)?;
            tx.execute_batch(
                "DROP TABLE IF EXISTS thread_snapshots;
                 DROP TABLE IF EXISTS threads;",
            )?;
            tx.execute(
                "DELETE FROM meta WHERE key = ?1",
                params![LEGACY_SHELVED_CHILD_SNAPSHOTS_META_KEY],
            )?;
            tx.execute_batch(
                "DELETE FROM event_log WHERE kind IN ('upsert_thread', 'delete_thread');
                 DROP INDEX IF EXISTS idx_event_log_created;
                 DROP INDEX IF EXISTS idx_threads_space;",
            )?;
            tx.execute_batch(FLEET_SETTINGS_DDL)?;
            tx.execute_batch(WORKTREE_QUARANTINES_DDL)?;
            tx.execute_batch(HANDOFF_TRANSFERS_DDL)?;
            tx.execute(
                "INSERT INTO meta(key, value) VALUES ('schema_version', '3')
                 ON CONFLICT(key) DO UPDATE SET value = '3'",
                [],
            )?;
            tx.execute_batch("PRAGMA user_version = 3;")?;
            tx.commit()?;
        } else {
            // Existing v3 database: ensure additive helper tables/columns exist.
            conn.execute_batch(SESSIONS_V3_DDL)?;
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            tx.execute_batch(THREAD_PUSHES_DDL)?;
            Self::migrate_pending_prs(&tx)?;
            tx.commit()?;
            conn.execute_batch(FLEET_SETTINGS_DDL)?;
            conn.execute_batch(WORKTREE_QUARANTINES_DDL)?;
            conn.execute_batch(HANDOFF_TRANSFERS_DDL)?;
            for col in ["handoff_lineage_json", "handoff_banner_json"] {
                if !Self::table_has_column(&conn, "sessions", col)? {
                    conn.execute_batch(&format!("ALTER TABLE sessions ADD COLUMN {col} TEXT;"))?;
                }
            }
            conn.execute_batch(
                "CREATE TABLE IF NOT EXISTS deleted_projects (
                    key        TEXT PRIMARY KEY,
                    deleted_at INTEGER NOT NULL
                 );
                 DROP INDEX IF EXISTS idx_event_log_created;
                 DROP INDEX IF EXISTS idx_threads_space;",
            )?;
            if !Self::table_has_column(&conn, "projects", "icon")? {
                conn.execute_batch("ALTER TABLE projects ADD COLUMN icon TEXT;")?;
            }
            if !Self::table_has_column(&conn, "sessions", "workspace_folder")? {
                conn.execute_batch(
                    "ALTER TABLE sessions ADD COLUMN workspace_folder TEXT NOT NULL DEFAULT '';",
                )?;
            }
            if !Self::table_has_column(&conn, "sessions", "awaiting_children_since")? {
                conn.execute_batch(
                    "ALTER TABLE sessions ADD COLUMN awaiting_children_since INTEGER;",
                )?;
            }
            if !Self::table_has_column(&conn, "sessions", "activated_at")? {
                conn.execute_batch("ALTER TABLE sessions ADD COLUMN activated_at INTEGER;")?;
            }
            conn.execute(
                "INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', '3')",
                [],
            )?;
            conn.execute_batch("PRAGMA user_version = 3;")?;
        }

        if !reclaim_tids.is_empty() {
            *self
                .startup_reclaim_terminals
                .lock()
                .unwrap_or_else(|e| e.into_inner()) = reclaim_tids;
        }
        for (col, ty) in [("doc_version", "INTEGER"), ("doc_core_id", "TEXT")] {
            if !Self::table_has_column(&conn, "deleted_tabs", col)? {
                conn.execute_batch(&format!("ALTER TABLE deleted_tabs ADD COLUMN {col} {ty};"))?;
            }
        }
        for (col, ty) in [("layout_doc", "INTEGER"), ("layout_core_id", "TEXT")] {
            if !Self::table_has_column(&conn, "sessions", col)? {
                conn.execute_batch(&format!("ALTER TABLE sessions ADD COLUMN {col} {ty};"))?;
            }
        }
        Self::migrate_legacy_project_colors(&conn)?;
        Ok(())
    }

    fn migrate_legacy_project_colors(conn: &Connection) -> Result<(), StoreError> {
        let mut stmt = conn.prepare(
            "SELECT key, color FROM projects WHERE custom_color = 0 AND color IS NOT NULL",
        )?;
        let rows: Vec<(String, String)> = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        drop(stmt);
        let updates: Vec<(String, String)> = rows
            .into_iter()
            .filter_map(|(key, old_hex)| {
                crate::domain::project::remap_legacy_project_color(&old_hex)
                    .map(|new_hex| (key, new_hex))
            })
            .collect();
        if updates.is_empty() {
            return Ok(());
        }
        let tx = conn.unchecked_transaction()?;
        for (key, new_hex) in updates {
            tx.execute(
                "UPDATE projects SET color = ?2 WHERE key = ?1 AND custom_color = 0",
                params![key, new_hex],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn ensure_local_core_id(&self, observed: Option<&str>) -> Result<String, StoreError> {
        let conn = self.conn_lock();
        let existing: Option<String> = conn
            .query_row("SELECT value FROM meta WHERE key = 'core_id'", [], |r| {
                r.get(0)
            })
            .optional()?;
        if let Some(cid) = observed.map(str::trim).filter(|s| !s.is_empty()) {
            if existing.as_deref() != Some(cid) {
                conn.execute(
                    "INSERT INTO meta(key, value) VALUES ('core_id', ?1)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    params![cid],
                )?;
            }
            return Ok(cid.to_string());
        }
        if let Some(val) = existing.filter(|s| !s.trim().is_empty()) {
            return Ok(val);
        }
        let mut bytes = [0u8; 16];
        rand::Rng::fill_bytes(&mut rand::rng(), &mut bytes);
        let generated = hex::encode(bytes);
        conn.execute(
            "INSERT INTO meta(key, value) VALUES ('core_id', ?1)",
            params![generated],
        )?;
        Ok(generated)
    }

    pub fn get_meta(&self, key: &str) -> Result<Option<String>, StoreError> {
        let conn = self.conn_lock();
        Ok(conn
            .query_row("SELECT value FROM meta WHERE key = ?1", params![key], |r| {
                r.get(0)
            })
            .optional()?)
    }

    pub fn set_meta(&self, key: &str, value: &str) -> Result<(), StoreError> {
        let conn = self.conn_lock();
        conn.execute(
            "INSERT INTO meta(key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    pub fn has_deferred_orphan_cleanups(&self) -> bool {
        self.has_deferred_orphan_cleanups.load(Ordering::Acquire)
    }

    fn load_deferred_orphan_cleanups_conn(
        conn: &Connection,
    ) -> Result<Vec<DeferredOrphanCleanup>, StoreError> {
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM meta WHERE key = ?1",
                params![DEFERRED_ORPHAN_CLEANUPS_META_KEY],
                |r| r.get(0),
            )
            .optional()?;
        let Some(raw) = raw else {
            return Ok(Vec::new());
        };
        let mut entries: Vec<DeferredOrphanCleanup> = parse_json_vec_or_empty(&raw);
        entries.retain(|e| !e.tids.is_empty());
        Ok(entries)
    }

    fn save_deferred_orphan_cleanups_conn(
        &self,
        conn: &Connection,
        entries: &[DeferredOrphanCleanup],
    ) -> Result<(), StoreError> {
        let clean: Vec<&DeferredOrphanCleanup> =
            entries.iter().filter(|e| !e.tids.is_empty()).collect();
        if clean.is_empty() {
            conn.execute(
                "DELETE FROM meta WHERE key = ?1",
                params![DEFERRED_ORPHAN_CLEANUPS_META_KEY],
            )?;
            self.has_deferred_orphan_cleanups
                .store(false, Ordering::Release);
        } else {
            let serialized = serde_json::to_string(&clean)?;
            conn.execute(
                "INSERT INTO meta(key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![DEFERRED_ORPHAN_CLEANUPS_META_KEY, serialized],
            )?;
            self.has_deferred_orphan_cleanups
                .store(true, Ordering::Release);
        }
        Ok(())
    }

    /// Durably record terminal IDs awaiting orphan cleanup verification. Merges duplicate
    /// `(min_version, core_id)` scopes and never evicts unresolved entries.
    pub fn record_deferred_orphan_cleanup(
        &self,
        mut entry: DeferredOrphanCleanup,
    ) -> Result<(), StoreError> {
        let mut seen = HashSet::new();
        entry.tids.retain(|tid| {
            let trimmed = tid.trim();
            !trimmed.is_empty() && seen.insert(tid.clone())
        });
        if entry.tids.is_empty() {
            return Ok(());
        }
        let conn = self.conn_lock();
        let mut entries = Self::load_deferred_orphan_cleanups_conn(&conn)?;
        if let Some(existing) = entries
            .iter_mut()
            .find(|e| e.min_version == entry.min_version && e.core_id == entry.core_id)
        {
            for tid in entry.tids {
                if !existing.tids.iter().any(|cur| cur == &tid) {
                    existing.tids.push(tid);
                }
            }
        } else {
            entries.push(entry);
        }
        self.save_deferred_orphan_cleanups_conn(&conn, &entries)
    }

    pub fn list_deferred_orphan_cleanups(&self) -> Result<Vec<DeferredOrphanCleanup>, StoreError> {
        let conn = self.conn_lock();
        Self::load_deferred_orphan_cleanups_conn(&conn)
    }

    /// Atomically remove explicitly resolved `(core_id, tid)` pairs and rotate transiently failed
    /// `(core_id, tid)` pairs behind unattempted work, reloading under `conn_lock` so concurrently
    /// recorded entries (including entries from a newly connected Core) are never overwritten or dropped.
    /// Returns the total count of remaining unresolved terminal IDs across all persisted entries.
    pub fn apply_deferred_orphan_cleanup_batch(
        &self,
        resolved: &HashSet<(Option<String>, String)>,
        failed: &HashSet<(Option<String>, String)>,
    ) -> Result<usize, StoreError> {
        let conn = self.conn_lock();
        let mut entries = Self::load_deferred_orphan_cleanups_conn(&conn)?;
        for entry in &mut entries {
            let cid = &entry.core_id;
            if !resolved.is_empty() {
                entry
                    .tids
                    .retain(|tid| !resolved.contains(&(cid.clone(), tid.clone())));
            }
            if !failed.is_empty() && !entry.tids.is_empty() {
                let mut unfailed = Vec::with_capacity(entry.tids.len());
                let mut failed_here = Vec::new();
                for tid in entry.tids.drain(..) {
                    if failed.contains(&(cid.clone(), tid.clone())) {
                        failed_here.push(tid);
                    } else {
                        unfailed.push(tid);
                    }
                }
                unfailed.extend(failed_here);
                entry.tids = unfailed;
            }
        }
        entries.retain(|e| !e.tids.is_empty());
        if !entries.is_empty() {
            let mut front = Vec::with_capacity(entries.len());
            let mut back = Vec::new();
            for entry in entries {
                let cid = &entry.core_id;
                if !entry.tids.is_empty()
                    && entry
                        .tids
                        .iter()
                        .any(|tid| failed.contains(&(cid.clone(), tid.clone())))
                {
                    back.push(entry);
                } else {
                    front.push(entry);
                }
            }
            front.extend(back);
            entries = front;
        }
        self.save_deferred_orphan_cleanups_conn(&conn, &entries)?;
        Ok(entries.iter().map(|e| e.tids.len()).sum())
    }

    fn append_event_tx(
        tx: &rusqlite::Transaction<'_>,
        kind: &str,
        entity_id: &str,
        payload: &Value,
        ts: i64,
    ) -> Result<i64, StoreError> {
        let span = tracing::info_span!(
            "store.append_event",
            event.kind = kind,
            seq = tracing::field::Empty
        );
        let _g = span.enter();
        let seq: i64 = tx
            .prepare_cached("SELECT COALESCE(MAX(seq), 0) + 1 FROM event_log")?
            .query_row([], |r| r.get(0))?;
        let payload_json = serde_json::to_string(payload)?;
        {
            let mut ins = tx.prepare_cached(
                "INSERT INTO event_log(seq, kind, entity_id, payload_json, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
            )?;
            ins.execute(params![seq, kind, entity_id, payload_json, ts])?;
        }
        span.record("seq", seq);
        if seq > EVENT_LOG_RING_LIMIT && seq % EVENT_LOG_PRUNE_INTERVAL == 0 {
            let cutoff = seq - EVENT_LOG_RING_LIMIT;
            if cutoff > 0 {
                let mut del = tx.prepare_cached("DELETE FROM event_log WHERE seq <= ?1")?;
                del.execute(params![cutoff])?;
            }
        }
        Ok(seq)
    }

    fn reserve_publish_ticket(&self, seq: i64) -> PublishTicket {
        let mut state = self.publish_queue.lock().unwrap_or_else(|e| e.into_inner());
        state.in_flight.insert(seq, None);
        PublishTicket {
            queue: Arc::clone(&self.publish_queue),
            seq,
            completed: false,
            cancel_reset: None,
        }
    }

    fn publish_event_under_lock(
        &self,
        events: Option<&EventBus>,
        core_id: &str,
        ev: &EventLogEntry,
    ) {
        if let Some(bus) = events {
            let domain_ev = DomainEvent::StatePatch {
                core_id: core_id.to_string(),
                machine: None,
                seq: ev.seq,
                kind: ev.kind.clone(),
                entity_id: ev.entity_id.clone(),
                payload: ev.payload.clone(),
            };
            let mut state = self.publish_queue.lock().unwrap_or_else(|e| e.into_inner());
            if state.in_flight.is_empty() {
                let _ = bus.send(domain_ev);
            } else {
                state
                    .in_flight
                    .insert(ev.seq, Some((bus.clone(), domain_ev)));
                drain_ready_publish_queue(&mut state);
            }
        }
    }

    #[allow(dead_code)]
    pub fn head_seq(&self) -> Result<i64, StoreError> {
        Ok(self.cache_read().head_seq)
    }

    fn head_seq_conn(conn: &Connection) -> Result<i64, rusqlite::Error> {
        conn.prepare_cached("SELECT COALESCE(MAX(seq), 0) FROM event_log")?
            .query_row([], |r| r.get(0))
    }

    fn row_to_project_record(r: &rusqlite::Row<'_>) -> rusqlite::Result<ProjectRecord> {
        Ok(ProjectRecord {
            key: r.get(0)?,
            folder: r.get(1)?,
            machine: None,
            name: r.get(2)?,
            custom_name: r.get::<_, i64>(3)? != 0,
            color: r.get(4)?,
            custom_color: r.get::<_, i64>(5)? != 0,
            favicon_path: r.get(6)?,
            favicon_checked_at: r.get(7)?,
            icon: r.get(8)?,
            sort_order: r.get(9)?,
            created_at: r.get(10)?,
            updated_at: r.get(11)?,
            archived_at: r.get(12)?,
        })
    }

    pub fn list_projects(&self) -> Result<BTreeMap<String, ProjectRecord>, StoreError> {
        Ok(self.cached_tables_for_snapshot()?.projects.clone())
    }

    fn list_projects_conn(
        conn: &Connection,
    ) -> Result<BTreeMap<String, ProjectRecord>, StoreError> {
        let mut stmt = conn.prepare_cached(
            "SELECT key, folder, name, custom_name, color, custom_color, favicon_path, favicon_checked_at, icon, sort_order, created_at, updated_at, archived_at
             FROM projects WHERE archived_at IS NULL ORDER BY sort_order ASC, key ASC",
        )?;
        let mut out = BTreeMap::new();
        let rows = stmt.query_map([], Self::row_to_project_record)?;
        for row in rows {
            let rec = row?;
            out.insert(rec.key.clone(), rec);
        }
        Ok(out)
    }

    fn get_project_tx(
        tx: &rusqlite::Transaction<'_>,
        key: &str,
    ) -> Result<Option<ProjectRecord>, StoreError> {
        let mut stmt = tx.prepare_cached(
            "SELECT key, folder, name, custom_name, color, custom_color, favicon_path, favicon_checked_at, icon, sort_order, created_at, updated_at, archived_at
             FROM projects WHERE key = ?1 AND archived_at IS NULL",
        )?;
        Ok(stmt
            .query_row(params![key], Self::row_to_project_record)
            .optional()?)
    }

    pub fn get_project(&self, key: &str) -> Result<Option<ProjectRecord>, StoreError> {
        let span = tracing::info_span!(
            "store.get_project",
            db.lock_wait_us = tracing::field::Empty,
            found = tracing::field::Empty
        );
        let _g = span.enter();
        let (conn, wait_us) = self.lock_timed();
        span.record("db.lock_wait_us", wait_us);
        let mut stmt = conn.prepare_cached(
            "SELECT key, folder, name, custom_name, color, custom_color, favicon_path, favicon_checked_at, icon, sort_order, created_at, updated_at, archived_at
             FROM projects WHERE key = ?1 AND archived_at IS NULL",
        )?;
        let found = stmt
            .query_row(params![key], Self::row_to_project_record)
            .optional()?;
        span.record("found", found.is_some());
        Ok(found)
    }

    const SESSIONS_SELECT_SQL: &'static str = "SELECT tab_id, space_id, title, title_source, last_seen_tab_name, jsonl_title, jsonl_title_checked_at,
                    session_discovery_checked_at, created_at, updated_at, last_activity_at,
                    shelf_state, pinned_at, settled_at, settled_reason, settled_active_anchor,
                    snoozed_at, snoozed_until, archived_at, child_baseline_json,
                    dormant, unloaded_at,
                    last_status, working_since, working_left_at, status_kind, status_msg, status_progress,
                    wake_seq, wake_origin_json, wake_at_ms, wake_awaiting_restore_settle, wake_restore_grace_until_ms, next_wake_seq,
                    unread, seen_turn, last_turn, turn_starts,
                    last_known_agent, live_agent, transcript_id, transcript_file, agent_started_at_ms, revision, workspace_folder,
                    awaiting_children_since, handoff_lineage_json, handoff_banner_json, activated_at
             FROM sessions";

    const SESSION_SNAPSHOTS_SELECT_SQL: &'static str = "SELECT tab_id, agent, transcript_id, transcript_file, transcript_file_exists, cwd, branch, is_scratch, title, preview_lines_json, captured_at, secondary_panes_json, pane_layout_json, pending_transcript_id
             FROM session_snapshots";

    pub fn list_sessions(&self) -> Result<BTreeMap<String, SessionAggregate>, StoreError> {
        Ok(self.cached_tables_for_snapshot()?.sessions.clone())
    }

    fn row_to_legacy_session_snapshot(r: &rusqlite::Row<'_>) -> rusqlite::Result<SessionSnapshot> {
        let mut snap = Self::row_to_session_snapshot(r)?;
        let sp_json: String = r.get(11)?;
        let legacy_panes: Vec<LegacySecondaryPaneSnapshot> = parse_json_vec_or_empty(&sp_json);
        snap.secondary_panes = legacy_panes.into_iter().map(Into::into).collect();
        Ok(snap)
    }

    fn row_to_session_snapshot(r: &rusqlite::Row<'_>) -> rusqlite::Result<SessionSnapshot> {
        let pjson: String = r.get(9)?;
        let preview_lines: Vec<String> = parse_json_vec_or_empty(&pjson);
        let sp_json: String = r.get(11)?;
        let secondary_panes: Vec<SecondaryPaneSnapshot> = parse_json_vec_or_empty(&sp_json);
        let pl_json: Option<String> = r.get(12)?;
        let pane_layout: Option<PaneLayoutNode> = pl_json
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .and_then(|s| serde_json::from_str(s).ok());
        let pending_transcript_id: Option<String> = r
            .get::<_, Option<String>>(13)?
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        Ok(SessionSnapshot {
            tab_id: r.get(0)?,
            agent: r.get(1)?,
            machine: None,
            transcript_id: r.get(2)?,
            pending_transcript_id,
            transcript_file: r.get(3)?,
            transcript_file_exists: r.get::<_, i64>(4)? != 0,
            cwd: r.get(5)?,
            branch: r.get(6)?,
            is_scratch: r.get::<_, i64>(7)? != 0,
            title: r.get(8)?,
            preview_lines,
            captured_at: r.get(10)?,
            secondary_panes,
            pane_layout,
        })
    }

    fn row_to_stored_session(r: &rusqlite::Row<'_>) -> rusqlite::Result<StoredSessionRow> {
        let baseline_json: Option<String> = r.get(19)?;
        let child_baseline: Option<BTreeMap<String, String>> = baseline_json
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .and_then(|s| serde_json::from_str(s).ok());

        let progress_raw: Option<i64> = r.get(27)?;
        let status_progress = progress_raw.and_then(|v| u8::try_from(v.clamp(0, 100)).ok());

        let wake_seq: Option<i64> = r.get(28)?;
        let wake_origin_json: Option<String> = r.get(29)?;
        let wake_at_ms: Option<i64> = r.get(30)?;
        let wake_awaiting: i64 = r.get(31)?;
        let wake_grace_until: Option<i64> = r.get(32)?;
        let wake = match (wake_seq, wake_origin_json, wake_at_ms) {
            (Some(seq), Some(origin_s), Some(at_ms)) => {
                serde_json::from_str::<WakeOrigin>(&origin_s)
                    .ok()
                    .map(|origin| WakeSignal {
                        seq: seq.max(1) as u64,
                        origin,
                        woke_at_ms: at_ms,
                        awaiting_restore_settle: wake_awaiting != 0,
                        restore_grace_until_ms: wake_grace_until,
                    })
            }
            _ => None,
        };

        Ok(StoredSessionRow {
            id: r.get(0)?,
            space_id: r.get(1)?,
            workspace_folder: r.get(44)?,
            title: r.get(2)?,
            title_source: r.get(3)?,
            last_seen_tab_name: r.get(4)?,
            jsonl_title: r.get(5)?,
            jsonl_title_checked_at: r.get(6)?,
            session_discovery_checked_at: r.get(7)?,
            created_at: r.get(8)?,
            updated_at: r.get(9)?,
            last_activity_at: r.get(10)?,
            shelf_state: r.get(11)?,
            activated_at: r.get(48)?,
            pinned_at: r.get(12)?,
            settled_at: r.get(13)?,
            settled_reason: r.get(14)?,
            settled_active_anchor: r.get(15)?,
            snoozed_at: r.get(16)?,
            snoozed_until: r.get(17)?,
            archived_at: r.get(18)?,
            child_baseline,
            dormant: r.get::<_, i64>(20)? != 0,
            unloaded_at: r.get(21)?,
            last_status: r.get(22)?,
            working_since: r.get(23)?,
            working_left_at: r.get(24)?,
            awaiting_children_since: r.get(45)?,
            status_kind: r.get(25)?,
            status_msg: r.get(26)?,
            status_progress,
            wake,
            next_wake_seq: r.get::<_, i64>(33)?.max(1) as u64,
            unread: r.get::<_, i64>(34)? != 0,
            seen_turn: r.get(35)?,
            last_turn: r.get(36)?,
            turn_starts: r.get(37)?,
            snapshot: None,
            last_known_agent: r.get(38)?,
            live_agent: r.get(39)?,
            transcript_id: r.get(40)?,
            transcript_file: r.get(41)?,
            agent_started_at_ms: r.get(42)?,
            revision: r.get(43)?,
            handoff_lineage: r
                .get::<_, Option<String>>(46)?
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .and_then(|s| serde_json::from_str::<HandoffLineage>(s).ok()),
            handoff_banner: r
                .get::<_, Option<String>>(47)?
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .and_then(|s| serde_json::from_str::<HandoffBanner>(s).ok()),
        })
    }

    fn list_sessions_conn(
        conn: &Connection,
    ) -> Result<BTreeMap<String, SessionAggregate>, StoreError> {
        let mut snap_stmt = conn.prepare_cached(Self::SESSION_SNAPSHOTS_SELECT_SQL)?;
        let mut snap_map: BTreeMap<String, SessionSnapshot> = BTreeMap::new();
        let srows = snap_stmt.query_map([], Self::row_to_session_snapshot)?;
        for s in srows {
            let snap = s?;
            snap_map.insert(snap.tab_id.clone(), snap);
        }

        let mut stmt = conn.prepare_cached(Self::SESSIONS_SELECT_SQL)?;
        let mut out = BTreeMap::new();
        let rows = stmt.query_map([], Self::row_to_stored_session)?;
        for row in rows {
            let mut rec = row?;
            rec.snapshot = snap_map.remove(&rec.id);
            let agg = SessionAggregate::from_persisted_row(rec);
            out.insert(agg.id().to_string(), agg);
        }
        Ok(out)
    }

    fn get_session_tx(
        tx: &rusqlite::Transaction<'_>,
        tab_id: &str,
    ) -> Result<Option<(SessionAggregate, Vec<TrackedPr>)>, StoreError> {
        let mut stmt =
            tx.prepare_cached(&format!("{} WHERE tab_id = ?1", Self::SESSIONS_SELECT_SQL))?;
        let mut rec = stmt
            .query_row(params![tab_id], Self::row_to_stored_session)
            .optional()?;
        let Some(ref mut row) = rec else {
            return Ok(None);
        };
        let mut snap_stmt = tx.prepare_cached(&format!(
            "{} WHERE tab_id = ?1",
            Self::SESSION_SNAPSHOTS_SELECT_SQL
        ))?;
        row.snapshot = snap_stmt
            .query_row(params![tab_id], Self::row_to_session_snapshot)
            .optional()?;
        let prs = Self::tracked_prs_for_tab(tx, tab_id)?;
        let agg = SessionAggregate::from_persisted_row(rec.unwrap());
        Ok(Some((agg, prs)))
    }

    pub fn get_session(
        &self,
        tab_id: &str,
    ) -> Result<Option<(SessionAggregate, Vec<TrackedPr>)>, StoreError> {
        let span = tracing::info_span!(
            "store.get_session",
            db.lock_wait_us = tracing::field::Empty,
            found = tracing::field::Empty
        );
        let _g = span.enter();
        let (conn, wait_us) = self.lock_timed();
        span.record("db.lock_wait_us", wait_us);
        let mut stmt =
            conn.prepare_cached(&format!("{} WHERE tab_id = ?1", Self::SESSIONS_SELECT_SQL))?;
        let mut rec = stmt
            .query_row(params![tab_id], Self::row_to_stored_session)
            .optional()?;
        let out = if let Some(mut row) = rec.take() {
            let mut snap_stmt = conn.prepare_cached(&format!(
                "{} WHERE tab_id = ?1",
                Self::SESSION_SNAPSHOTS_SELECT_SQL
            ))?;
            row.snapshot = snap_stmt
                .query_row(params![tab_id], Self::row_to_session_snapshot)
                .optional()?;
            let prs = Self::tracked_prs_for_tab(&conn, tab_id)?;
            Some((SessionAggregate::from_persisted_row(row), prs))
        } else {
            None
        };
        span.record("found", out.is_some());
        Ok(out)
    }

    pub fn get_settings_map(&self) -> Result<Map<String, Value>, StoreError> {
        let tables = self.cached_tables_for_snapshot()?;
        Ok(tables
            .settings
            .as_object()
            .cloned()
            .unwrap_or_else(default_synced_settings_map))
    }

    #[allow(dead_code)]
    pub fn get_explicit_settings_map(&self) -> Result<Map<String, Value>, StoreError> {
        let (conn, _) = self.lock_timed();
        Self::get_explicit_settings_map_conn(&conn)
    }

    pub fn get_explicit_settings_map_conn(
        conn: &Connection,
    ) -> Result<Map<String, Value>, StoreError> {
        let mut map = Map::new();
        let mut stmt = conn.prepare_cached("SELECT key, value_json FROM machine_settings")?;
        let rows = stmt.query_map([], |r| {
            let k: String = r.get(0)?;
            let vj: String = r.get(1)?;
            Ok((k, vj))
        })?;
        for row in rows {
            let (k, vj) = row?;
            if let Ok(v) = serde_json::from_str::<Value>(&vj)
                && let Some(norm) = normalize_stored_override_entry(&k, v)
            {
                map.insert(k, norm);
            }
        }
        Ok(map)
    }

    /// Keeps each Fleet-key row of `machine_settings` only where it differs from what this
    /// machine inherits (Fleet Common, else the default). Runs after every change to either layer,
    /// so an override never outlives its difference and cannot silently pin the machine.
    fn prune_redundant_overrides(conn: &Connection, ts: i64) -> Result<bool, StoreError> {
        let explicit = Self::get_explicit_settings_map_conn(conn)?;
        let (fleet, _) = Self::get_fleet_settings_conn(conn)?;
        let defaults = default_synced_settings_map();
        let mut changed = false;
        for (k, v) in &explicit {
            if !FLEET_SYNCED_KEYS.contains(&k.as_str()) {
                continue;
            }
            match sparse_machine_override(k, v, inherited_setting(k, &defaults, &fleet)) {
                None => {
                    conn.prepare_cached("DELETE FROM machine_settings WHERE key = ?1")?
                        .execute(params![k])?;
                    changed = true;
                }
                Some(sparse) if &sparse != v => {
                    conn.prepare_cached(
                        "UPDATE machine_settings SET value_json = ?1, updated_at = ?2 WHERE key = ?3",
                    )?
                    .execute(params![serde_json::to_string(&sparse)?, ts, k])?;
                    changed = true;
                }
                Some(_) => {}
            }
        }
        Ok(changed)
    }

    /// `update_settings` event payload: effective settings plus both layers they resolve from.
    fn settings_event_payload(conn: &Connection) -> Result<Value, StoreError> {
        let explicit = Self::get_explicit_settings_map_conn(conn)?;
        let (fleet_map, _) = Self::get_fleet_settings_conn(conn)?;
        let mut payload_map =
            compute_effective_settings(&default_synced_settings_map(), &fleet_map, &explicit);
        payload_map.insert("__settingsOverrides".into(), Value::Object(explicit));
        payload_map.insert("__fleetSettings".into(), Value::Object(fleet_map));
        Ok(Value::Object(payload_map))
    }

    #[allow(dead_code)]
    fn get_settings_map_conn(conn: &Connection) -> Result<Map<String, Value>, StoreError> {
        let overrides = Self::get_explicit_settings_map_conn(conn)?;
        let (fleet_map, _) = Self::get_fleet_settings_conn(conn)?;
        Ok(compute_effective_settings(
            &default_synced_settings_map(),
            &fleet_map,
            &overrides,
        ))
    }

    fn seed_hlc_from_fleet(&self) -> Result<(), StoreError> {
        let conn = self.conn_lock();
        let (_, entries) = Self::get_fleet_settings_conn(&conn)?;
        for entry in entries.values() {
            if let Some(ts) = parse_hlc_timestamp(&entry.hlc) {
                let _ = self.hlc.update_with_timestamp(&ts);
            }
        }
        Ok(())
    }

    pub fn get_fleet_settings_conn(
        conn: &Connection,
    ) -> Result<FleetSettingsLoadResult, StoreError> {
        let mut fleet_map = Map::new();
        let mut entries = BTreeMap::new();
        let mut stmt =
            conn.prepare_cached("SELECT key, value_json, hlc, tombstone FROM fleet_settings")?;
        let rows = stmt.query_map([], |r| {
            let k: String = r.get(0)?;
            let vj: Option<String> = r.get(1)?;
            let hlc: String = r.get(2)?;
            let tomb: i64 = r.get(3)?;
            Ok((k, vj, hlc, tomb != 0))
        })?;
        for row in rows {
            let (k, vj, hlc, tomb) = row?;
            if !FLEET_SYNCED_KEYS.contains(&k.as_str()) {
                continue;
            }
            if tomb {
                entries.insert(
                    k,
                    FleetSettingEntry {
                        value: None,
                        hlc,
                        tombstone: true,
                    },
                );
            } else if let Some(raw_str) = vj
                && let Ok(parsed) = serde_json::from_str::<Value>(&raw_str)
                && let Some(norm) = normalize_stored_setting_entry(&k, parsed)
            {
                fleet_map.insert(k.clone(), norm.clone());
                entries.insert(
                    k,
                    FleetSettingEntry {
                        value: Some(norm),
                        hlc,
                        tombstone: false,
                    },
                );
            }
        }
        Ok((fleet_map, entries))
    }

    pub fn list_fleet_setting_entries(
        &self,
    ) -> Result<BTreeMap<String, FleetSettingEntry>, StoreError> {
        let (conn, _) = self.lock_timed();
        let (_, entries) = Self::get_fleet_settings_conn(&conn)?;
        Ok(entries)
    }

    #[allow(dead_code)]
    pub fn get_fleet_settings_map(&self) -> Result<Map<String, Value>, StoreError> {
        let tables = self.cached_tables_for_snapshot()?;
        Ok(tables.fleet_settings.clone())
    }

    fn row_to_git_record(r: &rusqlite::Row<'_>) -> rusqlite::Result<GitInfoRecord> {
        Ok(GitInfoRecord {
            cwd: r.get(0)?,
            machine: None,
            checked_at: r.get(1)?,
            is_git: r.get::<_, i64>(2)? != 0,
            root: r.get(3)?,
            common_dir: r.get(4)?,
            branch: r.get(5)?,
            is_worktree: r.get::<_, i64>(6)? != 0,
            dirty: r.get::<_, i64>(7)? != 0,
            ahead_count: r.get(8)?,
            ahead_known: r.get::<_, i64>(9)? != 0,
            canonical_cwd: r.get(10)?,
            repo_identity: r.get(11)?,
            remote_url: r.get(12)?,
            remote_forge: r.get(13)?,
            remote_slug: r.get(14)?,
            default_branch: r.get(15)?,
        })
    }

    pub fn list_git_cache(&self) -> Result<BTreeMap<String, GitInfoRecord>, StoreError> {
        Ok(self.cached_tables_for_snapshot()?.git_cache.clone())
    }

    pub fn has_any_git_repo(&self) -> Result<bool, StoreError> {
        Ok(self
            .cached_tables_for_snapshot()?
            .git_cache
            .values()
            .any(|g| g.is_git))
    }

    fn list_git_cache_conn(
        conn: &Connection,
    ) -> Result<BTreeMap<String, GitInfoRecord>, StoreError> {
        let mut stmt = conn.prepare_cached(
            "SELECT cwd, checked_at, is_git, root, common_dir, branch, is_worktree, dirty, ahead_count, ahead_known, canonical_cwd, repo_identity, remote_url, remote_forge, remote_slug, default_branch FROM git_cache",
        )?;
        let mut out = BTreeMap::new();
        let rows = stmt.query_map([], Self::row_to_git_record)?;
        for row in rows {
            let rec = row?;
            out.insert(format!("local::{}", rec.cwd), rec);
        }
        Ok(out)
    }

    pub fn get_git_cache(&self, cwd: &str) -> Result<Option<GitInfoRecord>, StoreError> {
        let span = tracing::info_span!(
            "store.get_git_cache",
            db.lock_wait_us = tracing::field::Empty,
            found = tracing::field::Empty
        );
        let _g = span.enter();
        let (conn, wait_us) = self.lock_timed();
        span.record("db.lock_wait_us", wait_us);
        let found = Self::get_git_cache_conn(&conn, cwd)?;
        span.record("found", found.is_some());
        Ok(found)
    }

    fn get_git_cache_conn(
        conn: &Connection,
        cwd: &str,
    ) -> Result<Option<GitInfoRecord>, StoreError> {
        Ok(conn
            .prepare_cached(
                "SELECT cwd, checked_at, is_git, root, common_dir, branch, is_worktree, dirty, ahead_count, ahead_known, canonical_cwd, repo_identity, remote_url, remote_forge, remote_slug, default_branch FROM git_cache WHERE cwd = ?1",
            )?
            .query_row(params![cwd], Self::row_to_git_record)
            .optional()?)
    }

    fn row_to_pr_record(r: &rusqlite::Row<'_>) -> rusqlite::Result<PrInfoRecord> {
        Ok(PrInfoRecord {
            root: r.get(0)?,
            branch: r.get(1)?,
            machine: None,
            checked_at: r.get(2)?,
            none: r.get::<_, i64>(3)? != 0,
            number: r.get(4)?,
            title: r.get(5)?,
            url: r.get(6)?,
            state: r.get(7)?,
            is_draft: r.get::<_, Option<i64>>(8)?.map(|n| n != 0),
            head_ref_name: r.get(9)?,
            base_ref_name: r.get(10)?,
            additions: r.get(11)?,
            deletions: r.get(12)?,
        })
    }

    pub fn list_pr_cache(&self) -> Result<BTreeMap<String, PrInfoRecord>, StoreError> {
        Ok(self.cached_tables_for_snapshot()?.pr_cache.clone())
    }

    fn list_pr_cache_conn(conn: &Connection) -> Result<BTreeMap<String, PrInfoRecord>, StoreError> {
        let mut stmt = conn.prepare_cached(
            "SELECT root, branch, checked_at, none, number, title, url, state, is_draft, head_ref_name, base_ref_name, additions, deletions FROM pr_cache",
        )?;
        let mut out = BTreeMap::new();
        let rows = stmt.query_map([], Self::row_to_pr_record)?;
        for row in rows {
            let rec = row?;
            let k = format!("local::{}::{}", rec.root, rec.branch);
            out.insert(k, rec);
        }
        Ok(out)
    }

    #[allow(dead_code)]
    pub fn get_pr_cache(
        &self,
        root: &str,
        branch: &str,
    ) -> Result<Option<PrInfoRecord>, StoreError> {
        let span = tracing::info_span!(
            "store.get_pr_cache",
            db.lock_wait_us = tracing::field::Empty,
            found = tracing::field::Empty
        );
        let _g = span.enter();
        let (conn, wait_us) = self.lock_timed();
        span.record("db.lock_wait_us", wait_us);
        let mut stmt = conn.prepare_cached(
            "SELECT root, branch, checked_at, none, number, title, url, state, is_draft, head_ref_name, base_ref_name, additions, deletions FROM pr_cache WHERE root = ?1 AND branch = ?2",
        )?;
        let found = stmt
            .query_row(params![root, branch], Self::row_to_pr_record)
            .optional()?;
        span.record("found", found.is_some());
        Ok(found)
    }

    /// Records one `git push` of `branch` to `repo` made from inside `tab_id`.
    /// Returns `None` (nothing written) when the session row does not exist yet, so callers can retry later.
    /// A push onto a branch whose tracked PR already merged/closed starts a fresh tracking cycle. The row and its
    /// session event commit together.
    #[allow(clippy::too_many_arguments)]
    pub fn record_pending_push(
        &self,
        tab_id: &str,
        repo: &str,
        branch: &str,
        sha: &str,
        pushed_at: i64,
    ) -> Result<Option<SessionPrCommit>, StoreError> {
        self.record_push(tab_id, repo, branch, sha, pushed_at, true)
    }

    /// Records a push the `pre-push` hook announced. Whether it succeeds is not known yet, see
    /// [`PendingPrRow::confirmed_at`].
    pub fn record_claimed_push(
        &self,
        tab_id: &str,
        repo: &str,
        branch: &str,
        sha: &str,
        pushed_at: i64,
    ) -> Result<Option<SessionPrCommit>, StoreError> {
        self.record_push(tab_id, repo, branch, sha, pushed_at, false)
    }

    fn record_push(
        &self,
        tab_id: &str,
        repo: &str,
        branch: &str,
        sha: &str,
        pushed_at: i64,
        confirmed: bool,
    ) -> Result<Option<SessionPrCommit>, StoreError> {
        let mut conn = self.conn_lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let session_exists = tx
            .prepare_cached("SELECT 1 FROM sessions WHERE tab_id = ?1")?
            .query_row(params![tab_id], |_| Ok(()))
            .optional()?
            .is_some();
        if !session_exists {
            return Ok(None);
        }
        let mut row = tx
            .prepare_cached(&format!(
                "{PUSH_SELECT} WHERE tab_id = ?1 AND repo = ?2 AND branch = ?3"
            ))?
            .query_row(params![tab_id, repo, branch], Self::row_to_push)
            .optional()?
            .unwrap_or_else(|| PendingPrRow {
                tab_id: tab_id.to_string(),
                repo: repo.to_string(),
                branch: branch.to_string(),
                first_pushed_at: pushed_at,
                last_pushed_at: pushed_at,
                ..Default::default()
            });
        row.add_sha(sha.to_string());
        // A hook label read late must not replace a newer push. Reflog times are floored to the second.
        if pushed_at + 999 >= row.last_pushed_at {
            // Every earlier push is accounted for: this one needs its own confirmation.
            if !row.is_waiting() {
                row.confirmed_at = 0;
            }
            row.waiting_sha = sha.to_string();
        }
        if confirmed && row.confirmed_at == 0 {
            row.confirmed_at = pushed_at;
        }
        row.last_pushed_at = row.last_pushed_at.max(pushed_at);
        Self::write_pending_pr_tx(&tx, &row)?;
        let refresh = Self::session_refresh_event_tx(&tx, tab_id)?;
        tx.commit()?;
        Ok(self.finalize_pr_commit_under_lock(refresh))
    }

    /// Writes every column of `row` and of its PRs. Its session has to exist. A PR already stored with a later
    /// `checked_at` stays as it is, and one that was used up stays so unless it is open again.
    pub fn write_pending_pr_tx(
        tx: &rusqlite::Transaction<'_>,
        row: &PendingPrRow,
    ) -> Result<(), StoreError> {
        tx.prepare_cached(
            "INSERT INTO thread_pushes
                (tab_id, repo, branch, shas_json, first_pushed_at, last_pushed_at, confirmed_at, waiting_sha)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(tab_id, repo, branch) DO UPDATE SET
                shas_json = excluded.shas_json,
                first_pushed_at = excluded.first_pushed_at,
                last_pushed_at = excluded.last_pushed_at,
                confirmed_at = excluded.confirmed_at,
                waiting_sha = excluded.waiting_sha",
        )?
        .execute(params![
            row.tab_id,
            row.repo,
            row.branch,
            serde_json::to_string(&row.shas)?,
            row.first_pushed_at,
            row.last_pushed_at,
            row.confirmed_at,
            row.waiting_sha,
        ])?;
        let mut upsert_pr = tx.prepare_cached(
            "INSERT INTO thread_prs
                (tab_id, repo, branch, number, state, url, title, is_draft, additions, deletions,
                 checked_at, consumed_at, caused_settle_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
             ON CONFLICT(tab_id, repo, number) DO UPDATE SET
                branch = excluded.branch,
                state = excluded.state,
                url = excluded.url,
                title = excluded.title,
                is_draft = excluded.is_draft,
                additions = excluded.additions,
                deletions = excluded.deletions,
                checked_at = excluded.checked_at,
                consumed_at = CASE WHEN excluded.state = 'OPEN' THEN 0
                                   ELSE MAX(consumed_at, excluded.consumed_at) END,
                caused_settle_at = MAX(caused_settle_at, excluded.caused_settle_at)
             WHERE excluded.checked_at >= checked_at",
        )?;
        for pr in &row.prs {
            upsert_pr.execute(params![
                row.tab_id,
                row.repo,
                row.branch,
                pr.number,
                pr.state,
                pr.url,
                pr.title,
                pr.is_draft,
                pr.additions,
                pr.deletions,
                pr.checked_at,
                pr.consumed_at,
                pr.caused_settle_at,
            ])?;
        }
        Ok(())
    }

    /// Moves the rows of the one-PR-per-branch `thread_pending_prs` table into `thread_pushes` and `thread_prs`.
    /// A daemon up to v0.22 that runs after that creates the old table again, empty, so its rows are added to what
    /// is already here. Dropping the table also drops its `thread_pending_prs_restarted` trigger.
    fn migrate_pending_prs(tx: &rusqlite::Transaction<'_>) -> Result<(), StoreError> {
        if !Self::table_exists(tx, "thread_pending_prs")? {
            return Ok(());
        }
        for (col, ddl) in [
            ("pr_title", "pr_title TEXT NOT NULL DEFAULT ''"),
            ("pr_is_draft", "pr_is_draft INTEGER NOT NULL DEFAULT 0"),
            ("pr_additions", "pr_additions INTEGER NOT NULL DEFAULT 0"),
            ("pr_deletions", "pr_deletions INTEGER NOT NULL DEFAULT 0"),
            ("consumed_at", "consumed_at INTEGER NOT NULL DEFAULT 0"),
            (
                "caused_settle_at",
                "caused_settle_at INTEGER NOT NULL DEFAULT 0",
            ),
            ("confirmed_at", "confirmed_at INTEGER NOT NULL DEFAULT 0"),
        ] {
            if !Self::table_has_column(tx, "thread_pending_prs", col)? {
                tx.execute_batch(&format!("ALTER TABLE thread_pending_prs ADD COLUMN {ddl};"))?;
            }
        }
        let old_rows: Vec<PendingPrRow> = tx
            .prepare(
                "SELECT tab_id, repo, branch, shas_json, first_pushed_at, last_pushed_at, confirmed_at, pr_number,
                        pr_state, pr_url, checked_at, pr_title, pr_is_draft, pr_additions, pr_deletions,
                        consumed_at, caused_settle_at
                 FROM thread_pending_prs p
                 WHERE EXISTS (SELECT 1 FROM sessions s WHERE s.tab_id = p.tab_id)",
            )?
            .query_map([], |r| {
                let shas_json: String = r.get(3)?;
                Ok(PendingPrRow::from(TrackedBranchWire {
                    tab_id: r.get(0)?,
                    repo: r.get(1)?,
                    branch: r.get(2)?,
                    shas: serde_json::from_str(&shas_json).unwrap_or_default(),
                    first_pushed_at: r.get(4)?,
                    last_pushed_at: r.get(5)?,
                    confirmed_at: r.get(6)?,
                    pr_number: r.get(7)?,
                    pr_state: r.get(8)?,
                    pr_url: r.get(9)?,
                    checked_at: r.get(10)?,
                    pr_title: r.get(11)?,
                    pr_is_draft: r.get::<_, i64>(12)? != 0,
                    pr_additions: r.get(13)?,
                    pr_deletions: r.get(14)?,
                    consumed_at: r.get(15)?,
                    caused_settle_at: r.get(16)?,
                    ..Default::default()
                }))
            })?
            .collect::<Result<_, _>>()?;
        for mut row in old_rows {
            let known = tx
                .prepare_cached(&format!(
                    "{PUSH_SELECT} WHERE tab_id = ?1 AND repo = ?2 AND branch = ?3"
                ))?
                .query_row(params![row.tab_id, row.repo, row.branch], Self::row_to_push)
                .optional()?;
            if let Some(mut known) = known {
                for sha in std::mem::take(&mut row.shas) {
                    known.add_sha(sha);
                }
                row.shas = known.shas;
                row.first_pushed_at = row.first_pushed_at.min(known.first_pushed_at);
                if known.last_pushed_at > row.last_pushed_at {
                    row.last_pushed_at = known.last_pushed_at;
                    row.confirmed_at = known.confirmed_at;
                    row.waiting_sha = known.waiting_sha;
                }
            }
            Self::write_pending_pr_tx(tx, &row)?;
        }
        tx.execute_batch("DROP TABLE thread_pending_prs;")?;
        Ok(())
    }

    fn row_to_push(r: &rusqlite::Row<'_>) -> rusqlite::Result<PendingPrRow> {
        let shas_json: String = r.get(3)?;
        Ok(PendingPrRow {
            tab_id: r.get(0)?,
            repo: r.get(1)?,
            branch: r.get(2)?,
            shas: serde_json::from_str(&shas_json).unwrap_or_default(),
            first_pushed_at: r.get(4)?,
            last_pushed_at: r.get(5)?,
            confirmed_at: r.get(6)?,
            waiting_sha: r.get(7)?,
            prs: Vec::new(),
        })
    }

    /// Every pushed branch with its tracked PRs.
    pub fn list_pending_prs(&self) -> Result<Vec<PendingPrRow>, StoreError> {
        let conn = self.conn_lock();
        let mut prs: HashMap<(String, String, String), Vec<ThreadPr>> = HashMap::new();
        let mut stmt = conn.prepare_cached(THREAD_PR_SELECT)?;
        let rows = stmt.query_map([], |r| {
            Ok((
                (r.get(0)?, r.get(1)?, r.get(2)?),
                ThreadPr {
                    number: r.get(3)?,
                    state: r.get(4)?,
                    url: r.get(5)?,
                    title: r.get(6)?,
                    is_draft: r.get::<_, i64>(7)? != 0,
                    additions: r.get(8)?,
                    deletions: r.get(9)?,
                    checked_at: r.get(10)?,
                    consumed_at: r.get(11)?,
                    caused_settle_at: r.get(12)?,
                },
            ))
        })?;
        for row in rows {
            let (key, pr) = row?;
            prs.entry(key).or_default().push(pr);
        }
        let mut stmt =
            conn.prepare_cached(&format!("{PUSH_SELECT} ORDER BY tab_id, repo, branch"))?;
        let rows = stmt.query_map([], Self::row_to_push)?;
        let mut out = Vec::new();
        for row in rows {
            let mut row = row?;
            let key = (row.tab_id.clone(), row.repo.clone(), row.branch.clone());
            row.prs = prs.remove(&key).unwrap_or_default();
            out.push(row);
        }
        Ok(out)
    }

    pub fn has_pending_prs(&self) -> Result<bool, StoreError> {
        let conn = self.conn_lock();
        let has = conn
            .prepare_cached("SELECT 1 FROM thread_pushes LIMIT 1")?
            .query_row([], |_| Ok(()))
            .optional()?
            .is_some();
        Ok(has)
    }

    /// Stores one PR found to contain the branch's latest push.
    #[cfg(test)]
    pub fn update_pending_pr_lookup(
        &self,
        row: &PendingPrRow,
        pr: &PrLookup,
        checked_at: i64,
    ) -> Result<Option<SessionPrCommit>, StoreError> {
        let found = BranchLookup {
            prs: vec![pr.clone()],
            covered: true,
        };
        self.update_pending_pr_lookups_for_tab(&row.tab_id, &[(row, &found)], checked_at)
    }

    /// Batches all PR lookup updates for one `tab_id` into a single transaction and at most one session event.
    /// Only touches a branch with no push since `row` was read, so a push that lands during a slow `gh` lookup is
    /// never taken as covered. A reopened PR is unfinished work again, so it is no longer consumed. The row
    /// changes and the thread event commit together.
    pub fn update_pending_pr_lookups_for_tab(
        &self,
        tab_id: &str,
        updates: &[(&PendingPrRow, &BranchLookup)],
        checked_at: i64,
    ) -> Result<Option<SessionPrCommit>, StoreError> {
        if updates.is_empty() {
            return Ok(None);
        }
        let mut conn = self.conn_lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut total_changed = 0usize;
        {
            let mut unchanged = tx.prepare_cached(
                "SELECT 1 FROM thread_pushes
                 WHERE tab_id = ?1 AND repo = ?2 AND branch = ?3 AND last_pushed_at = ?4 AND waiting_sha = ?5",
            )?;
            let mut cover = tx.prepare_cached(
                "UPDATE thread_pushes SET waiting_sha = ''
                 WHERE tab_id = ?1 AND repo = ?2 AND branch = ?3 AND waiting_sha <> ''",
            )?;
            let mut upsert = tx.prepare_cached(
                "INSERT INTO thread_prs
                    (tab_id, repo, branch, number, state, url, checked_at, title, is_draft, additions, deletions)
                 VALUES (?1, ?2, ?3, ?4, ?5, NULLIF(?6, ''), ?7, ?8, ?9, ?10, ?11)
                 ON CONFLICT(tab_id, repo, number) DO UPDATE SET
                    branch = excluded.branch,
                    state = excluded.state,
                    url = excluded.url,
                    checked_at = excluded.checked_at,
                    title = excluded.title,
                    is_draft = excluded.is_draft,
                    additions = excluded.additions,
                    deletions = excluded.deletions,
                    consumed_at = CASE WHEN excluded.state = 'OPEN' THEN 0 ELSE consumed_at END",
            )?;
            for (row, found) in updates {
                if !unchanged.exists(params![
                    row.tab_id,
                    row.repo,
                    row.branch,
                    row.last_pushed_at,
                    row.waiting_sha
                ])? {
                    continue;
                }
                if found.covered {
                    total_changed += cover.execute(params![row.tab_id, row.repo, row.branch])?;
                }
                for pr in &found.prs {
                    total_changed += upsert.execute(params![
                        row.tab_id,
                        row.repo,
                        row.branch,
                        pr.number,
                        pr.state,
                        pr.url,
                        checked_at,
                        pr.title,
                        pr.is_draft,
                        pr.additions,
                        pr.deletions,
                    ])?;
                }
            }
        }
        let refresh = if total_changed > 0 {
            Self::session_refresh_event_tx(&tx, tab_id)?
        } else {
            None
        };
        tx.commit()?;
        Ok(self.finalize_pr_commit_under_lock(refresh))
    }

    #[allow(dead_code)]
    pub fn delete_pending_pr(
        &self,
        row: &PendingPrRow,
    ) -> Result<Option<SessionPrCommit>, StoreError> {
        self.delete_pending_prs_for_tab(&row.tab_id, &[row])
    }

    /// Stops waiting for the PR of expired pushes of one `tab_id`, in one transaction and one event. A branch
    /// with no tracked PR is dropped altogether.
    pub fn delete_pending_prs_for_tab(
        &self,
        tab_id: &str,
        rows: &[&PendingPrRow],
    ) -> Result<Option<SessionPrCommit>, StoreError> {
        if rows.is_empty() {
            return Ok(None);
        }
        let mut conn = self.conn_lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut total_changed = 0usize;
        {
            let mut delete = tx.prepare_cached(
                "DELETE FROM thread_pushes AS p
                 WHERE tab_id = ?1 AND repo = ?2 AND branch = ?3 AND last_pushed_at = ?4
                   AND NOT EXISTS (SELECT 1 FROM thread_prs r
                                   WHERE r.tab_id = p.tab_id AND r.repo = p.repo AND r.branch = p.branch)",
            )?;
            let mut stop_waiting = tx.prepare_cached(
                "UPDATE thread_pushes SET waiting_sha = ''
                 WHERE tab_id = ?1 AND repo = ?2 AND branch = ?3 AND last_pushed_at = ?4 AND waiting_sha <> ''",
            )?;
            for row in rows {
                let key = params![row.tab_id, row.repo, row.branch, row.last_pushed_at];
                total_changed += delete.execute(key)?;
                total_changed += stop_waiting.execute(key)?;
            }
        }
        let refresh = if total_changed > 0 {
            Self::session_refresh_event_tx(&tx, tab_id)?
        } else {
            None
        };
        tx.commit()?;
        Ok(self.finalize_pr_commit_under_lock(refresh))
    }

    /// Marks the tab's finished PRs consumed (kept for display, never settling it again) and stops waiting for
    /// pushes that never got a PR (`last_pushed_at < stale_before`), for a session they did not settle: it was
    /// already settled, pinned or snoozed, or the settle failed. Pushes that arrived after the decision stay
    /// tracked as new work.
    /// A settle they cause goes through [`Self::settle_session_from_prs`] instead. Returns count changed + refresh event.
    pub fn consume_finished_pending_prs(
        &self,
        tab_id: &str,
        stale_before: i64,
    ) -> Result<(usize, Option<SessionPrCommit>), StoreError> {
        let mut conn = self.conn_lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let n = Self::consume_finished_tx(&tx, tab_id, stale_before, None)?;
        let refresh = if n > 0 {
            Self::session_refresh_event_tx(&tx, tab_id)?
        } else {
            None
        };
        tx.commit()?;
        Ok((n, self.finalize_pr_commit_under_lock(refresh)))
    }

    fn finalize_pr_commit_under_lock(
        &self,
        raw: Option<(SessionAggregate, Vec<TrackedPr>, EventLogEntry)>,
    ) -> Option<SessionPrCommit> {
        raw.map(|(agg, prs, ev)| {
            self.cache_write().push_event(ev.clone());
            let ticket = self.reserve_publish_ticket(ev.seq);
            (agg, prs, ev, ticket)
        })
    }

    /// Settles the session through `f` and, in the same transaction, consumes its finished PRs stamped with that
    /// settle as their cause, so a stop between the two can never leave a settle without its attribution. Its
    /// `upsert_session` event already carries the result.
    pub fn settle_session_from_prs<F>(
        &self,
        tab_id: &str,
        stale_before: i64,
        f: F,
    ) -> Result<SessionTransitionCommit, StoreMutationError>
    where
        F: FnOnce(Option<SessionAggregate>) -> Result<(SessionAggregate, bool), DomainError>,
    {
        self.transition_session_with(tab_id, MutationPolicy::ExistingOnly, f, |tx, agg| {
            let cause = agg.settled_at().unwrap_or_else(now_ms);
            Self::consume_finished_tx(tx, tab_id, stale_before, Some(cause)).map(|_| ())
        })
    }

    fn consume_finished_tx(
        tx: &rusqlite::Transaction<'_>,
        tab_id: &str,
        stale_before: i64,
        cause: Option<i64>,
    ) -> Result<usize, StoreError> {
        let consumed = tx
            .prepare_cached(
                "UPDATE thread_prs
                 SET consumed_at = ?2, caused_settle_at = COALESCE(?3, caused_settle_at)
                 WHERE tab_id = ?1 AND consumed_at = 0 AND state IN ('MERGED', 'CLOSED')",
            )?
            .execute(params![tab_id, now_ms(), cause])?;
        let dropped = tx
            .prepare_cached(
                "DELETE FROM thread_pushes AS p
                 WHERE tab_id = ?1 AND last_pushed_at < ?2
                   AND NOT EXISTS (SELECT 1 FROM thread_prs r
                                   WHERE r.tab_id = p.tab_id AND r.repo = p.repo AND r.branch = p.branch)",
            )?
            .execute(params![tab_id, stale_before])?;
        let abandoned = tx
            .prepare_cached(
                "UPDATE thread_pushes SET waiting_sha = ''
                 WHERE tab_id = ?1 AND last_pushed_at < ?2 AND waiting_sha <> ''",
            )?
            .execute(params![tab_id, stale_before])?;
        Ok(consumed + dropped + abandoned)
    }

    fn row_to_tracked_pr(r: &rusqlite::Row<'_>) -> rusqlite::Result<(String, TrackedPr)> {
        Ok((
            r.get(0)?,
            TrackedPr {
                repo: r.get(1)?,
                branch: r.get(2)?,
                number: r.get(3)?,
                state: r.get(4)?,
                url: r.get(5)?,
                title: r.get(6)?,
                is_draft: r.get::<_, i64>(7)? != 0,
                additions: r.get(8)?,
                deletions: r.get(9)?,
                last_pushed_at: r.get(10)?,
                caused_settle_at: Some(r.get::<_, i64>(11)?).filter(|&t| t > 0),
            },
        ))
    }

    /// Each tracked PR once, plus one numberless entry per branch whose push still waits for a PR.
    const TRACKED_PR_SELECT: &'static str = "SELECT tab_id, repo, branch, number, state, url, title, is_draft, additions, deletions, last_pushed_at, caused_settle_at FROM (
        SELECT p.tab_id, p.repo, p.branch, r.number, r.state, r.url, r.title, r.is_draft, r.additions, r.deletions,
               p.last_pushed_at, r.caused_settle_at, p.first_pushed_at
        FROM thread_pushes p
        JOIN thread_prs r ON r.tab_id = p.tab_id AND r.repo = p.repo AND r.branch = p.branch
        UNION ALL
        SELECT p.tab_id, p.repo, p.branch, NULL, NULL, NULL, '', 0, 0, 0, p.last_pushed_at, 0, p.first_pushed_at
        FROM thread_pushes p
        WHERE p.waiting_sha <> '' AND NOT EXISTS (
            SELECT 1 FROM thread_prs r
            WHERE r.tab_id = p.tab_id AND r.repo = p.repo AND r.branch = p.branch AND r.state = 'OPEN')
    )";

    fn tracked_prs_by_tab(
        conn: &Connection,
    ) -> Result<BTreeMap<String, Vec<TrackedPr>>, StoreError> {
        let mut stmt = conn.prepare_cached(&format!(
            "{} ORDER BY tab_id, first_pushed_at, repo, branch, number",
            Self::TRACKED_PR_SELECT
        ))?;
        let mut out: BTreeMap<String, Vec<TrackedPr>> = BTreeMap::new();
        for row in stmt.query_map([], Self::row_to_tracked_pr)? {
            let (tab_id, pr) = row?;
            out.entry(tab_id).or_default().push(pr);
        }
        Ok(out)
    }

    fn tracked_prs_for_tab(conn: &Connection, tab_id: &str) -> Result<Vec<TrackedPr>, StoreError> {
        let mut stmt = conn.prepare_cached(&format!(
            "{} WHERE tab_id = ?1 ORDER BY first_pushed_at, repo, branch, number",
            Self::TRACKED_PR_SELECT
        ))?;
        let rows = stmt.query_map(params![tab_id], Self::row_to_tracked_pr)?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?.1);
        }
        Ok(out)
    }

    /// The `upsert_session` event for a session whose tracked pushes or PRs just changed, appended inside the
    /// transaction that changed them so the rows and the event commit together.
    fn session_refresh_event_tx(
        tx: &rusqlite::Transaction<'_>,
        tab_id: &str,
    ) -> Result<Option<(SessionAggregate, Vec<TrackedPr>, EventLogEntry)>, StoreError> {
        let Some((agg, tracked_prs)) = Self::get_session_tx(tx, tab_id)? else {
            return Ok(None);
        };
        let log_payload = SessionEventLogPayload {
            row: agg.to_persisted_row(),
            tracked_prs: tracked_prs.clone(),
        };
        let payload = serde_json::to_value(&log_payload)?;
        let ts = now_ms();
        let seq = Self::append_event_tx(tx, "upsert_session", tab_id, &payload, ts)?;
        Ok(Some((
            agg,
            tracked_prs,
            EventLogEntry {
                seq,
                kind: "upsert_session".to_string(),
                entity_id: tab_id.to_string(),
                payload,
                created_at: ts,
            },
        )))
    }

    fn list_deleted_tabs_conn(conn: &Connection) -> Result<Vec<String>, StoreError> {
        let mut stmt = conn.prepare_cached("SELECT tab_id FROM deleted_tabs ORDER BY tab_id")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    pub fn list_deleted_tabs(&self) -> Result<BTreeSet<String>, StoreError> {
        Ok(self
            .cached_tables_for_snapshot()?
            .deleted_tabs
            .iter()
            .cloned()
            .collect())
    }

    pub fn upsert_worktree_quarantine(
        &self,
        row: &WorktreeQuarantineRow,
    ) -> Result<(), StoreError> {
        let (conn, _wait_us) = self.lock_timed();
        conn.execute(
            "INSERT INTO worktree_quarantines (quarantine_path, original_path, main_repo, phase, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(quarantine_path) DO UPDATE SET
               original_path = excluded.original_path,
               main_repo = excluded.main_repo,
               phase = excluded.phase,
               created_at = excluded.created_at",
            params![
                row.quarantine_path,
                row.original_path,
                row.main_repo,
                row.phase,
                row.created_at
            ],
        )?;
        Ok(())
    }

    pub fn set_worktree_quarantine_phase(
        &self,
        quarantine_path: &str,
        phase: &str,
    ) -> Result<(), StoreError> {
        let (conn, _wait_us) = self.lock_timed();
        conn.execute(
            "UPDATE worktree_quarantines SET phase = ?2 WHERE quarantine_path = ?1",
            params![quarantine_path, phase],
        )?;
        Ok(())
    }

    pub fn delete_worktree_quarantine(&self, quarantine_path: &str) -> Result<(), StoreError> {
        let (conn, _wait_us) = self.lock_timed();
        conn.execute(
            "DELETE FROM worktree_quarantines WHERE quarantine_path = ?1",
            params![quarantine_path],
        )?;
        Ok(())
    }

    pub fn list_worktree_quarantines(&self) -> Result<Vec<WorktreeQuarantineRow>, StoreError> {
        let (conn, _wait_us) = self.lock_timed();
        let mut stmt = conn.prepare_cached(
            "SELECT quarantine_path, original_path, main_repo, phase, created_at
             FROM worktree_quarantines
             ORDER BY created_at ASC, quarantine_path ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            Ok(WorktreeQuarantineRow {
                quarantine_path: r.get(0)?,
                original_path: r.get(1)?,
                main_repo: r.get(2)?,
                phase: r.get(3)?,
                created_at: r.get(4)?,
            })
        })?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    /// Forgets that `tab_id` was deleted if `doc`, the herdr-app document that lists it, is newer
    /// than the one it was removed from: herdr-app opened the tab again. An older document is a
    /// late read of the removed tab. A Core that lost its state has a new id and counts versions
    /// from 0 again, so a document of another Core is never such a late read. Deletions without a
    /// version always stay.
    pub fn clear_reopened_tab_tombstone(
        &self,
        tab_id: &str,
        doc: DocRevision<'_>,
    ) -> Result<bool, StoreError> {
        let (conn, _wait_us) = self.lock_timed();
        let cleared = conn
            .prepare_cached(
                "DELETE FROM deleted_tabs WHERE tab_id = ?1 AND doc_version IS NOT NULL
                 AND (doc_version < ?2 OR doc_core_id IS NOT ?3)",
            )?
            .execute(params![tab_id, doc.version as i64, doc.core_id])?
            > 0;
        if cleared {
            self.cache_write().invalidate_tables();
        }
        Ok(cleared)
    }

    /// Records `doc` as the current layout and tells which sessions were last seen in another one.
    ///
    /// A layout is a Core id plus a document number. The number goes up when the version goes back:
    /// Core counts from 0 again after it lost the document. `listed` has the local tabs of `doc`, and
    /// whether Core knows a terminal of the tab or the tab is asleep. Only those sessions move to the
    /// current layout: a Core that lost its terminals can keep the document, and herdr-app then drops
    /// the dead tabs from it. `still_runs` tells whether a terminal of the session with this tab id and
    /// creation time runs: Core can also keep the terminals and lose its id.
    ///
    /// Sessions of a daemon that did not record layouts count as seen in another one, because it
    /// cannot be known whether a tab that is missing now was closed.
    pub fn observe_layout(
        &self,
        doc: DocRevision<'_>,
        listed: &HashMap<&str, bool>,
        still_runs: impl Fn(&str, i64) -> bool,
    ) -> Result<LayoutSurvey, StoreError> {
        let core_id = doc.core_id.unwrap_or("");
        let version = doc.version as i64;

        let (mut conn, _wait_us) = self.lock_timed();
        let tx = conn.transaction()?;
        let stored: Option<(i64, String, i64)> = tx
            .prepare_cached(
                "SELECT CAST(d.value AS INTEGER), c.value, CAST(v.value AS INTEGER)
                 FROM meta d, meta c, meta v
                 WHERE d.key = 'layout_doc' AND c.key = 'layout_core_id' AND v.key = 'layout_version'",
            )?
            .query_row([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .optional()?;
        let restarted = stored.as_ref().is_some_and(|(_, _, v)| version < *v);
        let doc_no = stored
            .as_ref()
            .map_or(1, |(n, _, _)| n + i64::from(restarted));
        if stored
            .as_ref()
            .is_none_or(|(n, c, v)| (*n, c.as_str(), *v) != (doc_no, core_id, version))
        {
            tx.prepare_cached(
                "INSERT OR REPLACE INTO meta(key, value)
                 VALUES ('layout_doc', ?1), ('layout_core_id', ?2), ('layout_version', ?3)",
            )?
            .execute(params![doc_no.to_string(), core_id, version.to_string()])?;
        }
        if restarted {
            // Versions of the lost document say nothing about the new one.
            tx.execute(
                "UPDATE deleted_tabs SET doc_version = 0
                 WHERE doc_version IS NOT NULL AND doc_core_id IS ?1",
                params![doc.core_id],
            )?;
        }

        let rows: Vec<(String, Option<i64>, Option<String>, i64)> = tx
            .prepare_cached(
                "SELECT tab_id, layout_doc, layout_core_id, created_at FROM sessions
                 WHERE layout_doc IS NOT ?1 OR layout_core_id IS NOT ?2",
            )?
            .query_map(params![doc_no, core_id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })?
            .collect::<Result<_, _>>()?;

        let mut survey = LayoutSurvey::default();
        for (id, row_doc, row_core, created_at) in rows {
            let known_to_core = listed.get(id.as_str()).copied();
            let foreign = id.starts_with(ADOPTED_TAB_PREFIX)
                && row_core.as_deref().is_some_and(|c| c != core_id)
                && (row_doc != Some(doc_no) || known_to_core.is_none())
                && !still_runs(&id, created_at);
            if known_to_core == Some(true) && !foreign {
                tx.prepare_cached(
                    "UPDATE sessions SET layout_doc = ?2, layout_core_id = ?3 WHERE tab_id = ?1",
                )?
                .execute(params![id, doc_no, core_id])?;
                continue;
            }
            if foreign {
                survey.foreign_terminal_ids.push(id.clone());
            }
            survey.earlier.insert(id);
        }
        tx.commit()?;
        Ok(survey)
    }

    /// Gives a session another tab id, with everything stored for it. Returns the events that remove
    /// the old id and add the new one.
    #[allow(clippy::type_complexity)]
    pub fn rename_session(
        &self,
        from: &str,
        to: &str,
    ) -> Result<
        Option<(
            (EventLogEntry, PublishTicket),
            (SessionAggregate, Vec<TrackedPr>, PublishTicket),
        )>,
        StoreError,
    > {
        let (mut conn, _wait_us) = self.lock_timed();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute_batch("PRAGMA defer_foreign_keys = ON;")?;
        for table in [
            "sessions",
            "session_snapshots",
            "thread_pushes",
            "thread_prs",
        ] {
            tx.execute(
                &format!("UPDATE {table} SET tab_id = ?2 WHERE tab_id = ?1"),
                params![from, to],
            )?;
        }
        let ts = now_ms();
        let payload = json!({ "id": from });
        let seq = Self::append_event_tx(&tx, "remove_session", from, &payload, ts)?;
        let Some((agg, tracked_prs, added)) = Self::session_refresh_event_tx(&tx, to)? else {
            return Ok(None);
        };
        tx.commit()?;
        let removed = EventLogEntry {
            seq,
            kind: "remove_session".to_string(),
            entity_id: from.to_string(),
            payload,
            created_at: ts,
        };
        let removed_ticket = self.reserve_publish_ticket(removed.seq);
        let added_ticket = self.reserve_publish_ticket(added.seq);
        let mut cache = self.cache_write();
        cache.push_event(removed.clone());
        cache.push_event(added);
        Ok(Some((
            (removed, removed_ticket),
            (agg, tracked_prs, added_ticket),
        )))
    }

    #[cfg(test)]
    pub fn prune_deleted_tabs(&self, still_present: &HashSet<String>) -> Result<usize, StoreError> {
        self.prune_deleted_tabs_with_grace(still_present, 0)
    }

    pub fn prune_deleted_tabs_with_grace(
        &self,
        still_present: &HashSet<String>,
        grace_ms: i64,
    ) -> Result<usize, StoreError> {
        let (mut conn, _wait_us) = self.lock_timed();
        let cutoff = now_ms().saturating_sub(grace_ms.max(0));
        let candidates: Vec<(String, i64)> = {
            let mut stmt =
                conn.prepare_cached("SELECT tab_id, deleted_at FROM deleted_tabs ORDER BY tab_id")?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))?;
            let mut out = Vec::new();
            for r in rows {
                out.push(r?);
            }
            out
        };
        let to_remove: Vec<String> = candidates
            .into_iter()
            .filter(|(id, del_at)| !still_present.contains(id) && *del_at <= cutoff)
            .map(|(id, _)| id)
            .collect();
        if to_remove.is_empty() {
            return Ok(0);
        }
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut removed = 0usize;
        {
            let mut stmt = tx.prepare_cached("DELETE FROM deleted_tabs WHERE tab_id = ?1")?;
            for id in &to_remove {
                removed += stmt.execute(params![id])?;
            }
        }
        tx.commit()?;
        if removed > 0 {
            self.cache_write().invalidate_tables();
        }
        Ok(removed)
    }

    fn list_deleted_projects_conn(conn: &Connection) -> Result<Vec<String>, StoreError> {
        let mut stmt = conn.prepare_cached("SELECT key FROM deleted_projects ORDER BY key")?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        let mut out = Vec::new();
        for row in rows {
            out.push(row?);
        }
        Ok(out)
    }

    #[allow(dead_code)]
    pub fn list_deleted_projects(&self) -> Result<BTreeSet<String>, StoreError> {
        Ok(self
            .cached_tables_for_snapshot()?
            .deleted_projects
            .iter()
            .cloned()
            .collect())
    }

    #[allow(dead_code)]
    pub fn prune_deleted_projects(
        &self,
        still_present: &HashSet<String>,
    ) -> Result<usize, StoreError> {
        let (mut conn, _wait_us) = self.lock_timed();
        let existing = Self::list_deleted_projects_conn(&conn)?;
        let to_remove: Vec<String> = existing
            .into_iter()
            .filter(|k| !still_present.contains(k))
            .collect();
        if to_remove.is_empty() {
            return Ok(0);
        }
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut removed = 0usize;
        {
            let mut stmt = tx.prepare_cached("DELETE FROM deleted_projects WHERE key = ?1")?;
            for k in &to_remove {
                removed += stmt.execute(params![k])?;
            }
        }
        tx.commit()?;
        if removed > 0 {
            self.cache_write().invalidate_tables();
        }
        Ok(removed)
    }

    /// Strict lock DAG: conn -> cache (never acquire conn while holding cache lock).
    fn load_or_get_tables_inner(&self) -> Result<(Arc<CachedTables>, i64, bool), StoreError> {
        if let Some(arc) = self.cache_read().cached_tables.clone() {
            return Ok((arc, 0, true));
        }
        let (conn, wait_us) = self.lock_timed();
        if let Some(arc) = self.cache_read().cached_tables.clone() {
            return Ok((arc, wait_us, true));
        }
        let epoch_before = self.cache_read().write_epoch;
        let head_seq = Self::head_seq_conn(&conn)?;
        let projects = Self::list_projects_conn(&conn)?;
        let sessions = Self::list_sessions_conn(&conn)?;
        let tracked_prs = Self::tracked_prs_by_tab(&conn)?;
        let settings_overrides = Self::get_explicit_settings_map_conn(&conn)?;
        let (fleet_settings, _) = Self::get_fleet_settings_conn(&conn)?;
        let settings = Value::Object(compute_effective_settings(
            &default_synced_settings_map(),
            &fleet_settings,
            &settings_overrides,
        ));
        let mut git_cache = Self::list_git_cache_conn(&conn)?;
        let mut pr_cache = Self::list_pr_cache_conn(&conn)?;
        let deleted_tabs = Self::list_deleted_tabs_conn(&conn)?;
        let deleted_projects = Self::list_deleted_projects_conn(&conn)?;
        {
            let cache = self.cache_read();
            for (k, ts) in &cache.git_checked_at {
                if let Some(ent) = git_cache.get_mut(k) {
                    ent.checked_at = ent.checked_at.max(*ts);
                }
            }
            for (k, ts) in &cache.pr_checked_at {
                if let Some(ent) = pr_cache.get_mut(k) {
                    ent.checked_at = ent.checked_at.max(*ts);
                }
            }
        }
        let tables = Arc::new(CachedTables {
            head_seq,
            projects,
            sessions,
            tracked_prs,
            settings,
            settings_overrides,
            fleet_settings,
            git_cache,
            pr_cache,
            deleted_tabs,
            deleted_projects,
        });
        {
            let mut cache = self.cache_write();
            if cache.write_epoch == epoch_before {
                cache.head_seq = head_seq;
                cache.cached_tables = Some(Arc::clone(&tables));
            }
        }
        Ok((tables, wait_us, false))
    }

    pub fn cached_tables_for_snapshot(&self) -> Result<Arc<CachedTables>, StoreError> {
        let span = tracing::info_span!(
            "store.snapshot",
            db.lock_wait_us = tracing::field::Empty,
            cache_hit = tracing::field::Empty,
            threads = tracing::field::Empty,
            projects = tracing::field::Empty,
            git_cache = tracing::field::Empty,
            pr_cache = tracing::field::Empty,
            head_seq = tracing::field::Empty
        );
        let _g = span.enter();
        let (tables, wait_us, cache_hit) = self.load_or_get_tables_inner()?;
        span.record("db.lock_wait_us", wait_us);
        span.record("cache_hit", cache_hit);
        span.record("head_seq", tables.head_seq);
        span.record("projects", tables.projects.len() as i64);
        span.record("threads", tables.sessions.len() as i64);
        span.record("git_cache", tables.git_cache.len() as i64);
        span.record("pr_cache", tables.pr_cache.len() as i64);
        Ok(tables)
    }

    pub fn project_tables_to_sessions(
        tables: &CachedTables,
        now: i64,
    ) -> BTreeMap<String, SessionView> {
        let rt = LiveRuntime::default();
        tables
            .sessions
            .iter()
            .map(|(id, agg)| {
                let prs = tables.tracked_prs.get(id).cloned();
                (id.clone(), agg.project(&rt, prs, now))
            })
            .collect()
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn snapshot(
        &self,
        core_id: &str,
        machines: Vec<Value>,
        cleanup: Value,
    ) -> Result<MachineStateSnapshot, StoreError> {
        let tables = self.cached_tables_for_snapshot()?;
        let sessions = Self::project_tables_to_sessions(&tables, now_ms());
        Ok(MachineStateSnapshot {
            core_id: core_id.to_string(),
            machine: None,
            head_seq: tables.head_seq,
            projects: tables.projects.clone(),
            sessions,
            settings: tables.settings.clone(),
            settings_overrides: tables.settings_overrides.clone(),
            fleet_settings: tables.fleet_settings.clone(),
            git_cache: tables.git_cache.clone(),
            pr_cache: tables.pr_cache.clone(),
            machines,
            cleanup,
            deleted_tabs: tables.deleted_tabs.clone(),
            deleted_projects: tables.deleted_projects.clone(),
            history: None,
            active_handoffs: self.list_active_handoff_transfers().unwrap_or_default(),
        })
    }

    fn write_project_row_tx(
        tx: &rusqlite::Transaction<'_>,
        rec: &ProjectRecord,
    ) -> Result<(), StoreError> {
        let mut stmt = tx.prepare_cached(
            "INSERT INTO projects(
                key, folder, name, custom_name, color, custom_color, favicon_path, favicon_checked_at, icon, sort_order, created_at, updated_at, archived_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
             ON CONFLICT(key) DO UPDATE SET
                folder = excluded.folder,
                name = excluded.name,
                custom_name = excluded.custom_name,
                color = excluded.color,
                custom_color = excluded.custom_color,
                favicon_path = excluded.favicon_path,
                favicon_checked_at = excluded.favicon_checked_at,
                icon = excluded.icon,
                sort_order = excluded.sort_order,
                created_at = MIN(projects.created_at, excluded.created_at),
                updated_at = excluded.updated_at,
                archived_at = excluded.archived_at",
        )?;
        stmt.execute(params![
            rec.key,
            rec.folder,
            rec.name,
            if rec.custom_name { 1 } else { 0 },
            rec.color,
            if rec.custom_color { 1 } else { 0 },
            rec.favicon_path,
            rec.favicon_checked_at,
            rec.icon,
            rec.sort_order,
            rec.created_at,
            rec.updated_at,
            rec.archived_at,
        ])?;
        Ok(())
    }

    pub fn reconcile_project_aliases(
        &self,
        core_id: &str,
        target_key: Option<&str>,
        events: Option<&EventBus>,
    ) -> Result<bool, StoreError> {
        // Resolve paths before taking the write lock. A directory lookup may block
        // on a mount, and most scans have nothing to migrate.
        let projects = self.list_projects()?;
        let mut aliases = BTreeMap::new();
        for project in projects.values() {
            let Some(folder) = verified_folder_key(&project.folder) else {
                continue;
            };
            let key = format!("local::{folder}");
            if key != project.key && target_key.is_none_or(|target| target == key) {
                aliases.insert(project.key.as_str(), (key, folder));
            }
        }
        if aliases.is_empty() {
            return Ok(false);
        }

        let (mut conn, _) = self.lock_timed();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let ts = now_ms();
        let mut emitted = Vec::new();
        let mut migrated = BTreeMap::new();
        for (alias_key, (key, folder)) in aliases {
            let Some(alias) = Self::get_project_tx(&tx, alias_key)? else {
                continue;
            };
            if alias.folder != projects[alias_key].folder || alias.archived_at.is_some() {
                continue;
            }
            let deleted = tx
                .query_row(
                    "SELECT 1 FROM deleted_projects WHERE key = ?1",
                    [&key],
                    |_| Ok(()),
                )
                .optional()?
                .is_some();
            if deleted && target_key.is_none() {
                // Automatic reconciliation must not restore a removed project.
                continue;
            }
            let mut survivor = Self::get_project_tx(&tx, &key)?
                .filter(|project| project.archived_at.is_none())
                .unwrap_or_else(|| alias.clone());
            if !survivor.custom_name && alias.custom_name {
                survivor.name.clone_from(&alias.name);
                survivor.custom_name = true;
            }
            if !survivor.custom_color && alias.custom_color {
                survivor.color.clone_from(&alias.color);
                survivor.custom_color = true;
            }
            if survivor.favicon_path.is_empty() {
                survivor.favicon_path.clone_from(&alias.favicon_path);
                survivor.favicon_checked_at = alias.favicon_checked_at;
            }
            if survivor.icon.is_none() {
                survivor.icon.clone_from(&alias.icon);
            }
            survivor.key.clone_from(&key);
            survivor.folder = folder;
            survivor.sort_order = survivor.sort_order.min(alias.sort_order);
            survivor.created_at = survivor.created_at.min(alias.created_at);
            survivor.updated_at = ts;
            tx.execute("DELETE FROM projects WHERE key = ?1", [alias_key])?;
            tx.execute("DELETE FROM deleted_projects WHERE key = ?1", [&key])?;
            Self::write_project_row_tx(&tx, &survivor)?;
            if let Some(mut git) = Self::get_git_cache_conn(&tx, &alias.folder)?
                && git.canonical_cwd.as_deref() != Some(&survivor.folder)
            {
                git.canonical_cwd = Some(survivor.folder.clone());
                Self::write_git_cache_row(&tx, &git)?;
                let git_key = format!("local::{}", git.cwd);
                let payload = serde_json::to_value(git)?;
                let seq = Self::append_event_tx(&tx, "upsert_git_cache", &git_key, &payload, ts)?;
                emitted.push(EventLogEntry {
                    seq,
                    kind: "upsert_git_cache".into(),
                    entity_id: git_key,
                    payload,
                    created_at: ts,
                });
            }
            for (kind, entity_id, payload) in [
                ("remove_project", alias_key, json!({ "key": alias_key })),
                (
                    "upsert_project",
                    key.as_str(),
                    serde_json::to_value(&survivor)?,
                ),
            ] {
                let seq = Self::append_event_tx(&tx, kind, entity_id, &payload, ts)?;
                emitted.push(EventLogEntry {
                    seq,
                    kind: kind.into(),
                    entity_id: entity_id.into(),
                    payload,
                    created_at: ts,
                });
            }
            migrated.insert(alias_key, key);
        }
        if !migrated.is_empty() {
            Self::migrate_project_settings(&tx, &migrated, ts, &mut emitted)?;
        }
        tx.commit()?;
        {
            let mut cache = self.cache_write();
            for event in &emitted {
                cache.push_event(event.clone());
            }
        }
        for event in &emitted {
            self.publish_event_under_lock(events, core_id, event);
        }
        Ok(!migrated.is_empty())
    }

    fn migrate_project_settings(
        tx: &rusqlite::Transaction<'_>,
        migrated: &BTreeMap<&str, String>,
        ts: i64,
        events: &mut Vec<EventLogEntry>,
    ) -> Result<(), StoreError> {
        let mut changed = false;
        for &setting in ["projectOrder"].iter().chain(PROJECT_OVERRIDE_MAP_KEYS) {
            let raw: Option<String> = tx
                .query_row(
                    "SELECT value_json FROM machine_settings WHERE key = ?1",
                    [setting],
                    |row| row.get(0),
                )
                .optional()?;
            let Some(mut value) = raw.and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
            else {
                continue;
            };
            let mut dirty = false;
            if let Some(order) = value.as_array_mut() {
                let mut seen = HashSet::new();
                order.retain_mut(|item| {
                    let Some(key) = item.as_str() else {
                        return true;
                    };
                    if let Some(target) = migrated.get(key) {
                        dirty = true;
                        *item = Value::String(target.clone());
                        return seen.insert(target.clone());
                    }
                    if migrated.values().any(|target| target == key) && !seen.insert(key.into()) {
                        dirty = true;
                        return false;
                    }
                    true
                });
            } else if value.is_object() {
                let prior_rules = normalize_stored_setting_entry(setting, value.clone());
                let keys: HashSet<_> = migrated
                    .values()
                    .flat_map(|target| {
                        [
                            target.as_str(),
                            target.strip_prefix("local::").unwrap_or(target),
                        ]
                    })
                    .collect();
                let overrides = value.as_object_mut().unwrap();
                let mut aliases = Map::new();
                overrides.retain(|key, rule| {
                    let (prefix, folder) = key.split_once("::").unwrap_or(("", key.as_str()));
                    let rewritten =
                        verified_folder_key(folder).is_some_and(|resolved| match prefix {
                            "" => keys.contains(resolved.as_str()),
                            "local" => keys.contains(format!("local::{resolved}").as_str()),
                            _ => false,
                        });
                    if rewritten {
                        aliases.insert(key.clone(), rule.clone());
                    }
                    !rewritten
                });
                dirty = !aliases.is_empty();
                if let Some(Value::Object(normalized)) =
                    normalize_stored_setting_entry(setting, Value::Object(aliases))
                {
                    overrides.extend(normalized);
                }
                // Leave raw rules intact if reordering them would change the normalized rules.
                if dirty && normalize_stored_setting_entry(setting, value.clone()) != prior_rules {
                    continue;
                }
            }
            if dirty {
                tx.execute(
                    "UPDATE machine_settings SET value_json = ?1, updated_at = ?2 WHERE key = ?3",
                    params![serde_json::to_string(&value)?, ts, setting],
                )?;
                changed = true;
            }
        }
        if changed {
            let payload = Self::settings_event_payload(tx)?;
            let seq = Self::append_event_tx(tx, "update_settings", "settings", &payload, ts)?;
            events.push(EventLogEntry {
                seq,
                kind: "update_settings".into(),
                entity_id: "settings".into(),
                payload,
                created_at: ts,
            });
        }
        Ok(())
    }

    pub fn upsert_project(&self, rec: &ProjectRecord) -> Result<(i64, EventLogEntry), StoreError> {
        let span = tracing::info_span!(
            "store.upsert_project",
            db.lock_wait_us = tracing::field::Empty,
            seq = tracing::field::Empty
        );
        let _g = span.enter();
        let (mut conn, wait_us) = self.lock_timed();
        span.record("db.lock_wait_us", wait_us);
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        Self::write_project_row_tx(&tx, rec)?;
        {
            let mut dst = tx.prepare_cached("DELETE FROM deleted_projects WHERE key = ?1")?;
            dst.execute(params![rec.key])?;
        }
        let payload = serde_json::to_value(rec)?;
        let ts = now_ms();
        let seq = Self::append_event_tx(&tx, "upsert_project", &rec.key, &payload, ts)?;
        tx.commit()?;
        let ev = EventLogEntry {
            seq,
            kind: "upsert_project".to_string(),
            entity_id: rec.key.clone(),
            payload,
            created_at: ts,
        };
        self.cache_write().push_event(ev.clone());
        span.record("seq", seq);
        Ok((seq, ev))
    }

    pub fn remove_project_with_bus(
        &self,
        core_id: &str,
        key: &str,
        record_tombstone: bool,
        events: Option<&EventBus>,
    ) -> Result<Option<EventLogEntry>, StoreError> {
        let span = tracing::info_span!(
            "store.remove_project",
            db.lock_wait_us = tracing::field::Empty
        );
        let _g = span.enter();
        let (mut conn, wait_us) = self.lock_timed();
        span.record("db.lock_wait_us", wait_us);
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let affected = {
            let mut stmt = tx.prepare_cached("DELETE FROM projects WHERE key = ?1")?;
            stmt.execute(params![key])?
        };
        let ts = now_ms();
        if record_tombstone {
            let mut tstmt = tx.prepare_cached(
                "INSERT OR REPLACE INTO deleted_projects(key, deleted_at) VALUES (?1, ?2)",
            )?;
            tstmt.execute(params![key, ts])?;
        }
        if affected == 0 && !record_tombstone {
            tx.commit()?;
            return Ok(None);
        }
        let payload = json!({ "key": key });
        let seq = Self::append_event_tx(&tx, "remove_project", key, &payload, ts)?;
        tx.commit()?;
        let ev = EventLogEntry {
            seq,
            kind: "remove_project".to_string(),
            entity_id: key.to_string(),
            payload,
            created_at: ts,
        };
        self.cache_write().push_event(ev.clone());
        self.publish_event_under_lock(events, core_id, &ev);
        Ok(Some(ev))
    }

    #[allow(dead_code)]
    pub fn remove_project(&self, key: &str) -> Result<Option<EventLogEntry>, StoreError> {
        self.remove_project_with_bus("", key, true, None)
    }

    pub fn transition_project<F>(
        &self,
        core_id: &str,
        key: &str,
        policy: MutationPolicy,
        events: Option<&EventBus>,
        f: F,
    ) -> Result<(Option<ProjectRecord>, Option<EventLogEntry>), StoreMutationError>
    where
        F: FnOnce(ProjectTxContext) -> Result<Option<(ProjectRecord, bool)>, DomainError>,
    {
        let span = tracing::info_span!(
            "store.transition_project",
            db.lock_wait_us = tracing::field::Empty,
            seq = tracing::field::Empty
        );
        let _g = span.enter();
        let (mut conn, wait_us) = self.lock_timed();
        span.record("db.lock_wait_us", wait_us);
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let is_deleted = tx
            .prepare_cached("SELECT 1 FROM deleted_projects WHERE key = ?1")?
            .query_row(params![key], |_| Ok(()))
            .optional()?
            .is_some();
        let existing = Self::get_project_tx(&tx, key)?;
        match policy {
            MutationPolicy::ExistingOnly => {
                if is_deleted {
                    return Err(StoreMutationError::Domain(DomainError::ProjectDeleted(
                        key.to_string(),
                    )));
                }
                if existing.is_none() {
                    return Err(StoreMutationError::Domain(DomainError::ProjectNotFound(
                        key.to_string(),
                    )));
                }
            }
            MutationPolicy::UpsertIfNotDeleted => {
                if is_deleted {
                    return Err(StoreMutationError::Domain(DomainError::ProjectDeleted(
                        key.to_string(),
                    )));
                }
            }
            MutationPolicy::CreateForce => {}
        }

        let other_colors: Vec<String> = {
            let mut stmt = tx.prepare_cached(
                "SELECT color FROM projects WHERE key != ?1 AND archived_at IS NULL AND color IS NOT NULL AND color != ''",
            )?;
            let rows = stmt.query_map(params![key], |r| r.get::<_, String>(0))?;
            let mut out = Vec::new();
            for row in rows {
                out.push(row?);
            }
            out
        };
        let next_sort_order: i32 = tx
            .prepare_cached(
                "SELECT COALESCE(MAX(sort_order) + 1, 0) FROM projects WHERE archived_at IS NULL",
            )?
            .query_row([], |r| r.get(0))?;

        let outcome = f(ProjectTxContext {
            existing: existing.clone(),
            is_deleted,
            other_colors,
            next_sort_order,
        })?;
        let Some((next_rec, changed)) = outcome else {
            return Ok((existing, None));
        };
        if !changed && existing.is_some() {
            return Ok((Some(next_rec), None));
        }

        Self::write_project_row_tx(&tx, &next_rec)?;
        if matches!(policy, MutationPolicy::CreateForce) {
            let mut dst = tx.prepare_cached("DELETE FROM deleted_projects WHERE key = ?1")?;
            dst.execute(params![next_rec.key])?;
        }
        let payload = serde_json::to_value(&next_rec)?;
        let ts = now_ms();
        let seq = Self::append_event_tx(&tx, "upsert_project", &next_rec.key, &payload, ts)?;
        tx.commit()?;
        let ev = EventLogEntry {
            seq,
            kind: "upsert_project".to_string(),
            entity_id: next_rec.key.clone(),
            payload,
            created_at: ts,
        };
        self.cache_write().push_event(ev.clone());
        self.publish_event_under_lock(events, core_id, &ev);
        span.record("seq", seq);
        Ok((Some(next_rec), Some(ev)))
    }

    pub fn reorder_projects_with_bus(
        &self,
        core_id: &str,
        order: &[String],
        events: Option<&EventBus>,
    ) -> Result<Vec<EventLogEntry>, StoreError> {
        let span = tracing::info_span!(
            "store.reorder_projects",
            db.lock_wait_us = tracing::field::Empty
        );
        let _g = span.enter();
        let (mut conn, wait_us) = self.lock_timed();
        span.record("db.lock_wait_us", wait_us);
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing = Self::list_projects_conn(&tx)?;
        let mut seen: HashSet<String> = HashSet::new();
        let mut ordered_keys: Vec<String> = Vec::with_capacity(existing.len());
        for k in order {
            if existing.contains_key(k) && seen.insert(k.clone()) {
                ordered_keys.push(k.clone());
            }
        }
        let mut remaining: Vec<&ProjectRecord> = existing
            .values()
            .filter(|p| !seen.contains(&p.key))
            .collect();
        remaining.sort_by(|a, b| {
            a.sort_order
                .cmp(&b.sort_order)
                .then_with(|| a.key.cmp(&b.key))
        });
        for p in remaining {
            ordered_keys.push(p.key.clone());
        }

        let ts = now_ms();
        let mut emitted = Vec::new();
        for (idx, k) in ordered_keys.into_iter().enumerate() {
            if let Some(prev) = existing.get(&k) {
                let desired_order = idx as i32;
                if prev.sort_order != desired_order {
                    let mut next = prev.clone();
                    next.sort_order = desired_order;
                    next.updated_at = ts;
                    Self::write_project_row_tx(&tx, &next)?;
                    let payload = serde_json::to_value(&next)?;
                    let seq =
                        Self::append_event_tx(&tx, "upsert_project", &next.key, &payload, ts)?;
                    emitted.push(EventLogEntry {
                        seq,
                        kind: "upsert_project".to_string(),
                        entity_id: next.key,
                        payload,
                        created_at: ts,
                    });
                }
            }
        }
        tx.commit()?;
        if !emitted.is_empty() {
            let mut cache = self.cache_write();
            for ev in &emitted {
                cache.push_event(ev.clone());
            }
        }
        for ev in &emitted {
            self.publish_event_under_lock(events, core_id, ev);
        }
        Ok(emitted)
    }

    fn write_session_row_tx(
        tx: &rusqlite::Transaction<'_>,
        agg: &SessionAggregate,
    ) -> Result<(), StoreError> {
        let row = agg.to_persisted_row();
        let child_baseline_json = row
            .child_baseline
            .as_ref()
            .filter(|m| !m.is_empty())
            .map(serde_json::to_string)
            .transpose()?;
        let wake_seq = row.wake.as_ref().map(|w| w.seq as i64);
        let wake_origin_json = row
            .wake
            .as_ref()
            .map(|w| serde_json::to_string(&w.origin))
            .transpose()?;
        let wake_at_ms = row.wake.as_ref().map(|w| w.woke_at_ms);
        let wake_awaiting_restore_settle =
            if row.wake.as_ref().is_some_and(|w| w.awaiting_restore_settle) {
                1_i64
            } else {
                0_i64
            };
        let wake_restore_grace_until_ms = row.wake.as_ref().and_then(|w| w.restore_grace_until_ms);

        let handoff_lineage_json = row
            .handoff_lineage
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let handoff_banner_json = row
            .handoff_banner
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;

        let mut stmt = tx.prepare_cached(
            "INSERT INTO sessions(
                tab_id, space_id, title, title_source, last_seen_tab_name, jsonl_title, jsonl_title_checked_at,
                session_discovery_checked_at, created_at, updated_at, last_activity_at,
                shelf_state, pinned_at, settled_at, settled_reason, settled_active_anchor,
                snoozed_at, snoozed_until, archived_at, child_baseline_json,
                dormant, unloaded_at,
                last_status, working_since, working_left_at, status_kind, status_msg, status_progress,
                wake_seq, wake_origin_json, wake_at_ms, wake_awaiting_restore_settle, wake_restore_grace_until_ms, next_wake_seq,
                unread, seen_turn, last_turn, turn_starts,
                last_known_agent, live_agent, transcript_id, transcript_file, agent_started_at_ms, revision, workspace_folder,
                awaiting_children_since, handoff_lineage_json, handoff_banner_json, activated_at,
                layout_doc, layout_core_id
             ) VALUES (
                ?1, ?2, ?3, ?4, ?5, ?6, ?7,
                ?8, ?9, ?10, ?11,
                ?12, ?13, ?14, ?15, ?16,
                ?17, ?18, ?19, ?20,
                ?21, ?22,
                ?23, ?24, ?25, ?26, ?27, ?28,
                ?29, ?30, ?31, ?32, ?33, ?34,
                ?35, ?36, ?37, ?38,
                ?39, ?40, ?41, ?42, ?43, ?44, ?45,
                ?46, ?47, ?48, ?49,
                (SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'layout_doc'),
                (SELECT value FROM meta WHERE key = 'layout_core_id')
             )
             ON CONFLICT(tab_id) DO UPDATE SET
                space_id = excluded.space_id,
                workspace_folder = excluded.workspace_folder,
                title = excluded.title,
                title_source = excluded.title_source,
                last_seen_tab_name = excluded.last_seen_tab_name,
                jsonl_title = excluded.jsonl_title,
                jsonl_title_checked_at = excluded.jsonl_title_checked_at,
                session_discovery_checked_at = excluded.session_discovery_checked_at,
                updated_at = excluded.updated_at,
                last_activity_at = excluded.last_activity_at,
                shelf_state = excluded.shelf_state,
                pinned_at = excluded.pinned_at,
                settled_at = excluded.settled_at,
                settled_reason = excluded.settled_reason,
                settled_active_anchor = excluded.settled_active_anchor,
                snoozed_at = excluded.snoozed_at,
                snoozed_until = excluded.snoozed_until,
                archived_at = excluded.archived_at,
                child_baseline_json = excluded.child_baseline_json,
                dormant = excluded.dormant,
                unloaded_at = excluded.unloaded_at,
                last_status = excluded.last_status,
                working_since = excluded.working_since,
                working_left_at = excluded.working_left_at,
                status_kind = excluded.status_kind,
                status_msg = excluded.status_msg,
                status_progress = excluded.status_progress,
                wake_seq = excluded.wake_seq,
                wake_origin_json = excluded.wake_origin_json,
                wake_at_ms = excluded.wake_at_ms,
                wake_awaiting_restore_settle = excluded.wake_awaiting_restore_settle,
                wake_restore_grace_until_ms = excluded.wake_restore_grace_until_ms,
                next_wake_seq = excluded.next_wake_seq,
                unread = excluded.unread,
                seen_turn = excluded.seen_turn,
                last_turn = excluded.last_turn,
                turn_starts = excluded.turn_starts,
                last_known_agent = excluded.last_known_agent,
                live_agent = excluded.live_agent,
                transcript_id = excluded.transcript_id,
                transcript_file = excluded.transcript_file,
                agent_started_at_ms = excluded.agent_started_at_ms,
                revision = excluded.revision,
                awaiting_children_since = excluded.awaiting_children_since,
                handoff_lineage_json = excluded.handoff_lineage_json,
                handoff_banner_json = excluded.handoff_banner_json,
                activated_at = excluded.activated_at",
        )?;
        stmt.execute(params![
            row.id,
            row.space_id,
            row.title,
            row.title_source,
            row.last_seen_tab_name,
            row.jsonl_title,
            row.jsonl_title_checked_at,
            row.session_discovery_checked_at,
            row.created_at,
            row.updated_at,
            row.last_activity_at,
            row.shelf_state,
            row.pinned_at,
            row.settled_at,
            row.settled_reason,
            row.settled_active_anchor,
            row.snoozed_at,
            row.snoozed_until,
            row.archived_at,
            child_baseline_json,
            if row.dormant { 1_i64 } else { 0_i64 },
            row.unloaded_at,
            row.last_status,
            row.working_since,
            row.working_left_at,
            row.status_kind,
            row.status_msg,
            row.status_progress.map(i64::from),
            wake_seq,
            wake_origin_json,
            wake_at_ms,
            wake_awaiting_restore_settle,
            wake_restore_grace_until_ms,
            row.next_wake_seq as i64,
            if row.unread { 1_i64 } else { 0_i64 },
            row.seen_turn,
            row.last_turn,
            row.turn_starts,
            row.last_known_agent,
            row.live_agent,
            row.transcript_id,
            row.transcript_file,
            row.agent_started_at_ms,
            row.revision,
            row.workspace_folder,
            row.awaiting_children_since,
            handoff_lineage_json,
            handoff_banner_json,
            row.activated_at,
        ])?;
        Ok(())
    }

    fn write_session_snapshot_tx(
        tx: &rusqlite::Transaction<'_>,
        tab_id: &str,
        snap: &SessionSnapshot,
    ) -> Result<(), StoreError> {
        let lines_json = serde_json::to_string(&snap.preview_lines)?;
        let secondary_json = serde_json::to_string(&snap.secondary_panes)?;
        let pane_layout_json = snap
            .pane_layout
            .as_ref()
            .map(serde_json::to_string)
            .transpose()?;
        let pending_transcript_id = snap
            .pending_transcript_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let mut sstmt = tx.prepare_cached(
            "INSERT INTO session_snapshots(
                tab_id, agent, transcript_id, transcript_file, transcript_file_exists, cwd, branch, is_scratch, title, preview_lines_json, captured_at, secondary_panes_json, pane_layout_json, pending_transcript_id
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
             ON CONFLICT(tab_id) DO UPDATE SET
                agent = excluded.agent,
                transcript_id = excluded.transcript_id,
                transcript_file = excluded.transcript_file,
                transcript_file_exists = excluded.transcript_file_exists,
                cwd = excluded.cwd,
                branch = excluded.branch,
                is_scratch = excluded.is_scratch,
                title = excluded.title,
                preview_lines_json = excluded.preview_lines_json,
                captured_at = excluded.captured_at,
                secondary_panes_json = excluded.secondary_panes_json,
                pane_layout_json = excluded.pane_layout_json,
                pending_transcript_id = excluded.pending_transcript_id",
        )?;
        sstmt.execute(params![
            tab_id,
            snap.agent,
            snap.transcript_id,
            snap.transcript_file,
            if snap.transcript_file_exists { 1 } else { 0 },
            snap.cwd,
            snap.branch,
            if snap.is_scratch { 1 } else { 0 },
            snap.title,
            lines_json,
            snap.captured_at,
            secondary_json,
            pane_layout_json,
            pending_transcript_id,
        ])?;
        Ok(())
    }

    pub fn upsert_session(
        &self,
        agg: &SessionAggregate,
    ) -> Result<(SessionAggregate, Vec<TrackedPr>, EventLogEntry), StoreError> {
        let span = tracing::info_span!(
            "store.upsert_session",
            db.lock_wait_us = tracing::field::Empty,
            seq = tracing::field::Empty
        );
        let _g = span.enter();
        let (mut conn, wait_us) = self.lock_timed();
        span.record("db.lock_wait_us", wait_us);
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        Self::write_session_row_tx(&tx, agg)?;
        if let Some(snap) = agg.snapshot() {
            Self::write_session_snapshot_tx(&tx, agg.id(), snap)?;
        }
        {
            let mut dstmt = tx.prepare_cached("DELETE FROM deleted_tabs WHERE tab_id = ?1")?;
            dstmt.execute(params![agg.id()])?;
        }
        let tracked_prs = Self::tracked_prs_for_tab(&tx, agg.id())?;
        let log_payload = SessionEventLogPayload {
            row: agg.to_persisted_row(),
            tracked_prs: tracked_prs.clone(),
        };
        let payload = serde_json::to_value(&log_payload)?;
        let ts = now_ms();
        let seq = Self::append_event_tx(&tx, "upsert_session", agg.id(), &payload, ts)?;
        tx.commit()?;
        let ev = EventLogEntry {
            seq,
            kind: "upsert_session".to_string(),
            entity_id: agg.id().to_string(),
            payload,
            created_at: ts,
        };
        self.cache_write().push_event(ev.clone());
        span.record("seq", seq);
        Ok((agg.clone(), tracked_prs, ev))
    }

    #[cfg(test)]
    pub fn transition_session<F>(
        &self,
        tab_id: &str,
        policy: MutationPolicy,
        f: F,
    ) -> Result<(SessionAggregate, Vec<TrackedPr>, Option<EventLogEntry>), StoreMutationError>
    where
        F: FnOnce(Option<SessionAggregate>) -> Result<(SessionAggregate, bool), DomainError>,
    {
        self.transition_session_with(tab_id, policy, f, |_, _| Ok(()))
            .map(|(agg, prs, ev_opt)| (agg, prs, ev_opt.map(|(ev, _ticket)| ev)))
    }

    /// [`Self::transition_session`], plus `after`, run inside the same transaction once a changed record is written
    /// and before its event is built, for writes that must commit with the transition.
    pub fn transition_session_with<F, G>(
        &self,
        tab_id: &str,
        policy: MutationPolicy,
        f: F,
        after: G,
    ) -> Result<SessionTransitionCommit, StoreMutationError>
    where
        F: FnOnce(Option<SessionAggregate>) -> Result<(SessionAggregate, bool), DomainError>,
        G: FnOnce(&rusqlite::Transaction<'_>, &SessionAggregate) -> Result<(), StoreError>,
    {
        let span = tracing::info_span!(
            "store.transition_session",
            db.lock_wait_us = tracing::field::Empty,
            seq = tracing::field::Empty
        );
        let _g = span.enter();
        let (mut conn, wait_us) = self.lock_timed();
        span.record("db.lock_wait_us", wait_us);
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let is_deleted = tx
            .prepare_cached("SELECT 1 FROM deleted_tabs WHERE tab_id = ?1")?
            .query_row(params![tab_id], |_| Ok(()))
            .optional()?
            .is_some();
        let existing = Self::get_session_tx(&tx, tab_id)?;
        match policy {
            MutationPolicy::ExistingOnly => {
                if is_deleted {
                    return Err(StoreMutationError::Domain(DomainError::SessionDeleted));
                }
                if existing.is_none() {
                    return Err(StoreMutationError::Domain(DomainError::NotFound(
                        tab_id.to_string(),
                    )));
                }
            }
            MutationPolicy::UpsertIfNotDeleted => {
                if is_deleted {
                    return Err(StoreMutationError::Domain(DomainError::SessionDeleted));
                }
            }
            MutationPolicy::CreateForce => {}
        }

        let existing_agg = existing.as_ref().map(|(agg, _)| agg.clone());
        let (next_agg, changed) = f(existing_agg)?;
        if !changed {
            if let Some((agg, prs)) = existing {
                return Ok((agg, prs, None));
            }
            return Ok((next_agg, Vec::new(), None));
        }

        Self::write_session_row_tx(&tx, &next_agg)?;
        if let Some(snap) = next_agg.snapshot()
            && existing.as_ref().and_then(|(e, _)| e.snapshot()) != Some(snap)
        {
            Self::write_session_snapshot_tx(&tx, next_agg.id(), snap)?;
        }
        if matches!(policy, MutationPolicy::CreateForce) {
            let mut dstmt = tx.prepare_cached("DELETE FROM deleted_tabs WHERE tab_id = ?1")?;
            dstmt.execute(params![next_agg.id()])?;
        }
        after(&tx, &next_agg)?;
        let tracked_prs = Self::tracked_prs_for_tab(&tx, next_agg.id())?;
        let log_payload = SessionEventLogPayload {
            row: next_agg.to_persisted_row(),
            tracked_prs: tracked_prs.clone(),
        };
        let payload = serde_json::to_value(&log_payload)?;
        let ts = now_ms();
        let seq = Self::append_event_tx(&tx, "upsert_session", next_agg.id(), &payload, ts)?;
        tx.commit()?;
        let ev = EventLogEntry {
            seq,
            kind: "upsert_session".to_string(),
            entity_id: next_agg.id().to_string(),
            payload,
            created_at: ts,
        };
        self.cache_write().push_event(ev.clone());
        let ticket = self.reserve_publish_ticket(seq);
        span.record("seq", seq);
        Ok((next_agg, tracked_prs, Some((ev, ticket))))
    }

    pub fn delete_session_tx_and_log(
        &self,
        tab_id: &str,
        force_tombstone: bool,
        removed_in_doc: Option<DocRevision<'_>>,
    ) -> Result<Option<(EventLogEntry, PublishTicket)>, StoreError> {
        let span = tracing::info_span!(
            "store.delete_session",
            db.lock_wait_us = tracing::field::Empty
        );
        let _g = span.enter();
        let (mut conn, wait_us) = self.lock_timed();
        span.record("db.lock_wait_us", wait_us);
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let affected = {
            let mut stmt = tx.prepare_cached("DELETE FROM sessions WHERE tab_id = ?1")?;
            stmt.execute(params![tab_id])?
        };
        let ts = now_ms();
        if affected > 0 || force_tombstone {
            let mut tstmt = tx.prepare_cached(
                "INSERT OR REPLACE INTO deleted_tabs(tab_id, deleted_at, doc_version, doc_core_id)
                 VALUES (?1, ?2, ?3, ?4)",
            )?;
            tstmt.execute(params![
                tab_id,
                ts,
                removed_in_doc.map(|d| d.version as i64),
                removed_in_doc.and_then(|d| d.core_id)
            ])?;
        }
        if affected == 0 && !force_tombstone {
            tx.commit()?;
            return Ok(None);
        }
        let payload = json!({ "id": tab_id });
        let seq = Self::append_event_tx(&tx, "remove_session", tab_id, &payload, ts)?;
        tx.commit()?;
        let ev = EventLogEntry {
            seq,
            kind: "remove_session".to_string(),
            entity_id: tab_id.to_string(),
            payload,
            created_at: ts,
        };
        self.cache_write().push_event(ev.clone());
        let ticket = self.reserve_publish_ticket(seq);
        Ok(Some((ev, ticket)))
    }

    #[cfg(test)]
    pub fn delete_session(&self, tab_id: &str) -> Result<Option<EventLogEntry>, StoreError> {
        self.delete_session_tx_and_log(tab_id, false, None)
            .map(|opt| opt.map(|(ev, _ticket)| ev))
    }

    pub fn update_settings_patch_with_bus(
        &self,
        core_id: &str,
        patch: &Map<String, Value>,
        events: Option<&EventBus>,
    ) -> Result<EventLogEntry, StoreError> {
        let span = tracing::info_span!(
            "store.update_settings_patch",
            db.lock_wait_us = tracing::field::Empty,
            seq = tracing::field::Empty
        );
        let _g = span.enter();
        let (mut conn, wait_us) = self.lock_timed();
        span.record("db.lock_wait_us", wait_us);
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let ts = now_ms();
        {
            let mut stmt = tx.prepare_cached(
                "INSERT INTO machine_settings(key, value_json, updated_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
            )?;
            for (k, v) in patch {
                if let Some(norm) = normalize_stored_setting_entry(k, v.clone()) {
                    let vj = serde_json::to_string(&norm)?;
                    stmt.execute(params![k, vj, ts])?;
                }
            }
        }
        Self::prune_redundant_overrides(&tx, ts)?;
        let payload = Self::settings_event_payload(&tx)?;
        let seq = Self::append_event_tx(&tx, "update_settings", "settings", &payload, ts)?;
        tx.commit()?;
        let ev = EventLogEntry {
            seq,
            kind: "update_settings".to_string(),
            entity_id: "settings".to_string(),
            payload,
            created_at: ts,
        };
        self.cache_write().push_event(ev.clone());
        self.publish_event_under_lock(events, core_id, &ev);
        span.record("seq", seq);
        Ok(ev)
    }

    pub fn update_settings_patch(
        &self,
        patch: &Map<String, Value>,
    ) -> Result<EventLogEntry, StoreError> {
        self.update_settings_patch_with_bus("", patch, None)
    }

    pub fn reset_settings_keys_with_bus(
        &self,
        core_id: &str,
        keys: &[&str],
        events: Option<&EventBus>,
    ) -> Result<EventLogEntry, StoreError> {
        let span = tracing::info_span!(
            "store.update_settings_patch",
            db.lock_wait_us = tracing::field::Empty,
            seq = tracing::field::Empty
        );
        let _g = span.enter();
        let (mut conn, wait_us) = self.lock_timed();
        span.record("db.lock_wait_us", wait_us);
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let ts = now_ms();
        {
            let mut stmt = tx.prepare_cached("DELETE FROM machine_settings WHERE key = ?1")?;
            for k in keys {
                stmt.execute(params![k])?;
            }
        }
        let payload = Self::settings_event_payload(&tx)?;
        let seq = Self::append_event_tx(&tx, "update_settings", "settings", &payload, ts)?;
        tx.commit()?;
        let ev = EventLogEntry {
            seq,
            kind: "update_settings".to_string(),
            entity_id: "settings".to_string(),
            payload,
            created_at: ts,
        };
        self.cache_write().push_event(ev.clone());
        self.publish_event_under_lock(events, core_id, &ev);
        span.record("seq", seq);
        Ok(ev)
    }

    pub fn update_fleet_settings_patch_with_bus(
        &self,
        core_id: &str,
        patch: &Map<String, Value>,
        events: Option<&EventBus>,
    ) -> Result<EventLogEntry, StoreError> {
        let span = tracing::info_span!(
            "store.update_fleet_settings_patch",
            db.lock_wait_us = tracing::field::Empty,
            seq = tracing::field::Empty
        );
        let _g = span.enter();
        let (mut conn, wait_us) = self.lock_timed();
        span.record("db.lock_wait_us", wait_us);
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let ts = now_ms();
        {
            let mut stmt = tx.prepare_cached(
                "INSERT INTO fleet_settings(key, value_json, hlc, tombstone, updated_at)
                 VALUES (?1, ?2, ?3, 0, ?4)
                 ON CONFLICT(key) DO UPDATE SET
                   value_json = excluded.value_json,
                   hlc = excluded.hlc,
                   tombstone = 0,
                   updated_at = excluded.updated_at",
            )?;
            for (k, v) in patch {
                if !FLEET_SYNCED_KEYS.contains(&k.as_str()) {
                    continue;
                }
                if let Some(norm) = normalize_stored_setting_entry(k, v.clone()) {
                    let vj = serde_json::to_string(&norm)?;
                    let hlc_str = self.hlc.new_timestamp().to_string();
                    stmt.execute(params![k, vj, hlc_str, ts])?;
                }
            }
        }
        Self::prune_redundant_overrides(&tx, ts)?;
        let payload = Self::settings_event_payload(&tx)?;
        let seq = Self::append_event_tx(&tx, "update_settings", "settings", &payload, ts)?;
        tx.commit()?;
        let ev = EventLogEntry {
            seq,
            kind: "update_settings".to_string(),
            entity_id: "settings".to_string(),
            payload,
            created_at: ts,
        };
        self.cache_write().push_event(ev.clone());
        self.publish_event_under_lock(events, core_id, &ev);
        span.record("seq", seq);
        Ok(ev)
    }

    pub fn reset_fleet_settings_keys_with_bus(
        &self,
        core_id: &str,
        keys: &[&str],
        events: Option<&EventBus>,
    ) -> Result<EventLogEntry, StoreError> {
        let span = tracing::info_span!(
            "store.reset_fleet_settings_keys",
            db.lock_wait_us = tracing::field::Empty,
            seq = tracing::field::Empty
        );
        let _g = span.enter();
        let (mut conn, wait_us) = self.lock_timed();
        span.record("db.lock_wait_us", wait_us);
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let ts = now_ms();
        {
            let mut stmt = tx.prepare_cached(
                "INSERT INTO fleet_settings(key, value_json, hlc, tombstone, updated_at)
                 VALUES (?1, NULL, ?2, 1, ?3)
                 ON CONFLICT(key) DO UPDATE SET
                   value_json = NULL,
                   hlc = excluded.hlc,
                   tombstone = 1,
                   updated_at = excluded.updated_at",
            )?;
            for k in keys {
                if !FLEET_SYNCED_KEYS.contains(k) {
                    continue;
                }
                let hlc_str = self.hlc.new_timestamp().to_string();
                stmt.execute(params![k, hlc_str, ts])?;
            }
        }
        Self::prune_redundant_overrides(&tx, ts)?;
        let payload = Self::settings_event_payload(&tx)?;
        let seq = Self::append_event_tx(&tx, "update_settings", "settings", &payload, ts)?;
        tx.commit()?;
        let ev = EventLogEntry {
            seq,
            kind: "update_settings".to_string(),
            entity_id: "settings".to_string(),
            payload,
            created_at: ts,
        };
        self.cache_write().push_event(ev.clone());
        self.publish_event_under_lock(events, core_id, &ev);
        span.record("seq", seq);
        Ok(ev)
    }

    pub fn merge_fleet_settings_with_bus(
        &self,
        core_id: &str,
        incoming: &BTreeMap<String, FleetSettingEntry>,
        events: Option<&EventBus>,
    ) -> Result<(bool, Option<EventLogEntry>), StoreError> {
        if incoming.is_empty() {
            return Ok((false, None));
        }
        let span = tracing::info_span!(
            "store.merge_fleet_settings",
            db.lock_wait_us = tracing::field::Empty,
            seq = tracing::field::Empty
        );
        let _g = span.enter();
        let (mut conn, wait_us) = self.lock_timed();
        span.record("db.lock_wait_us", wait_us);
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let ts = now_ms();
        let (_, local_entries) = Self::get_fleet_settings_conn(&tx)?;
        let mut changed = false;
        {
            let mut stmt = tx.prepare_cached(
                "INSERT INTO fleet_settings(key, value_json, hlc, tombstone, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(key) DO UPDATE SET
                   value_json = excluded.value_json,
                   hlc = excluded.hlc,
                   tombstone = excluded.tombstone,
                   updated_at = excluded.updated_at",
            )?;
            for (k, ent) in incoming {
                if !FLEET_SYNCED_KEYS.contains(&k.as_str()) {
                    continue;
                }
                let Some(in_ts) = parse_hlc_timestamp(&ent.hlc) else {
                    continue;
                };
                if let Err(err) = self.hlc.update_with_timestamp(&in_ts) {
                    tracing::warn!(
                        "ignoring fleet setting '{}' with excessive HLC clock drift: {}",
                        k,
                        err
                    );
                    continue;
                }
                let wins = match local_entries.get(k) {
                    None => true,
                    Some(cur) => compare_hlc(&ent.hlc, &cur.hlc) == std::cmp::Ordering::Greater,
                };
                if !wins {
                    continue;
                }
                if ent.tombstone {
                    stmt.execute(params![k, Option::<String>::None, ent.hlc, 1_i64, ts])?;
                    changed = true;
                } else if let Some(ref val) = ent.value
                    && let Some(norm) = normalize_stored_setting_entry(k, val.clone())
                {
                    let vj = serde_json::to_string(&norm)?;
                    stmt.execute(params![k, Some(vj), ent.hlc, 0_i64, ts])?;
                    changed = true;
                }
            }
        }
        if !changed {
            tx.commit()?;
            return Ok((false, None));
        }
        Self::prune_redundant_overrides(&tx, ts)?;
        let payload = Self::settings_event_payload(&tx)?;
        let seq = Self::append_event_tx(&tx, "update_settings", "settings", &payload, ts)?;
        tx.commit()?;
        let ev = EventLogEntry {
            seq,
            kind: "update_settings".to_string(),
            entity_id: "settings".to_string(),
            payload,
            created_at: ts,
        };
        self.cache_write().push_event(ev.clone());
        self.publish_event_under_lock(events, core_id, &ev);
        span.record("seq", seq);
        Ok((true, Some(ev)))
    }

    #[cfg(test)]
    pub fn reset_settings_keys(&self, keys: &[&str]) -> Result<EventLogEntry, StoreError> {
        self.reset_settings_keys_with_bus("", keys, None)
    }

    #[allow(dead_code)]
    pub fn upsert_git_cache(&self, rec: &GitInfoRecord) -> Result<EventLogEntry, StoreError> {
        let span = tracing::info_span!(
            "store.upsert_git_cache",
            db.lock_wait_us = tracing::field::Empty,
            seq = tracing::field::Empty,
            changed = true
        );
        let _g = span.enter();
        let (mut conn, wait_us) = self.lock_timed();
        span.record("db.lock_wait_us", wait_us);
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        Self::write_git_cache_row(&tx, rec)?;
        let key = format!("local::{}", rec.cwd);
        let payload = serde_json::to_value(rec)?;
        let ts = now_ms();
        let seq = Self::append_event_tx(&tx, "upsert_git_cache", &key, &payload, ts)?;
        tx.commit()?;
        let ev = EventLogEntry {
            seq,
            kind: "upsert_git_cache".to_string(),
            entity_id: key,
            payload,
            created_at: ts,
        };
        self.cache_write().push_event(ev.clone());
        span.record("seq", seq);
        Ok(ev)
    }

    fn write_git_cache_row(
        tx: &rusqlite::Transaction<'_>,
        rec: &GitInfoRecord,
    ) -> Result<(), StoreError> {
        let mut stmt = tx.prepare_cached(
            "INSERT INTO git_cache(cwd, checked_at, is_git, root, common_dir, branch, is_worktree, dirty, ahead_count, ahead_known, canonical_cwd, repo_identity, remote_url, remote_forge, remote_slug, default_branch)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
             ON CONFLICT(cwd) DO UPDATE SET
                checked_at = excluded.checked_at,
                is_git = excluded.is_git,
                root = excluded.root,
                common_dir = excluded.common_dir,
                branch = excluded.branch,
                is_worktree = excluded.is_worktree,
                dirty = excluded.dirty,
                ahead_count = excluded.ahead_count,
                ahead_known = excluded.ahead_known,
                canonical_cwd = excluded.canonical_cwd,
                repo_identity = excluded.repo_identity,
                remote_url = excluded.remote_url,
                remote_forge = excluded.remote_forge,
                remote_slug = excluded.remote_slug,
                default_branch = excluded.default_branch",
        )?;
        stmt.execute(params![
            rec.cwd,
            rec.checked_at,
            if rec.is_git { 1 } else { 0 },
            rec.root,
            rec.common_dir,
            rec.branch,
            if rec.is_worktree { 1 } else { 0 },
            if rec.dirty { 1 } else { 0 },
            rec.ahead_count,
            if rec.ahead_known { 1 } else { 0 },
            rec.canonical_cwd,
            rec.repo_identity,
            rec.remote_url,
            rec.remote_forge,
            rec.remote_slug,
            rec.default_branch,
        ])?;
        Ok(())
    }

    pub fn upsert_git_cache_if_changed_with_bus(
        &self,
        core_id: &str,
        rec: &GitInfoRecord,
        events: Option<&EventBus>,
    ) -> Result<(GitInfoRecord, bool, Option<EventLogEntry>), StoreError> {
        let span = tracing::info_span!(
            "store.upsert_git_cache",
            db.lock_wait_us = tracing::field::Empty,
            seq = tracing::field::Empty,
            changed = tracing::field::Empty
        );
        let _g = span.enter();
        let key = format!("local::{}", rec.cwd);
        let (mut conn, wait_us) = self.lock_timed();
        span.record("db.lock_wait_us", wait_us);
        let existing = {
            let mut stmt = conn.prepare_cached(
                "SELECT cwd, checked_at, is_git, root, common_dir, branch, is_worktree, dirty, ahead_count, ahead_known, canonical_cwd, repo_identity, remote_url, remote_forge, remote_slug, default_branch
                 FROM git_cache WHERE cwd = ?1",
            )?;
            stmt.query_row(params![rec.cwd], Self::row_to_git_record)
                .optional()?
        };
        if let Some(mut cur) = existing
            && cur.semantic_eq(rec)
        {
            let mem_prev = self
                .cache_read()
                .git_checked_at
                .get(&key)
                .copied()
                .unwrap_or(0);
            let effective_checked_at = cur.checked_at.max(mem_prev).max(rec.checked_at);
            if effective_checked_at > cur.checked_at.max(mem_prev) {
                self.cache_write()
                    .update_git_checked_at_in_place(&key, effective_checked_at);
            }
            cur.checked_at = effective_checked_at;
            span.record("changed", false);
            return Ok((cur, false, None));
        }
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        Self::write_git_cache_row(&tx, rec)?;
        let payload = serde_json::to_value(rec)?;
        let ts = now_ms();
        let seq = Self::append_event_tx(&tx, "upsert_git_cache", &key, &payload, ts)?;
        tx.commit()?;
        let ev = EventLogEntry {
            seq,
            kind: "upsert_git_cache".to_string(),
            entity_id: key,
            payload,
            created_at: ts,
        };
        self.cache_write().push_event(ev.clone());
        self.publish_event_under_lock(events, core_id, &ev);
        span.record("seq", seq);
        span.record("changed", true);
        Ok((rec.clone(), true, Some(ev)))
    }

    #[cfg(test)]
    pub fn upsert_git_cache_if_changed(
        &self,
        rec: &GitInfoRecord,
    ) -> Result<(GitInfoRecord, bool, Option<EventLogEntry>), StoreError> {
        self.upsert_git_cache_if_changed_with_bus("", rec, None)
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn touch_git_cache_checked_at(&self, cwd: &str, checked_at: i64) -> Result<(), StoreError> {
        let key = format!("local::{}", cwd);
        self.cache_write()
            .update_git_checked_at_in_place(&key, checked_at);
        Ok(())
    }

    #[allow(dead_code)]
    pub fn upsert_pr_cache(&self, rec: &PrInfoRecord) -> Result<EventLogEntry, StoreError> {
        let span = tracing::info_span!(
            "store.upsert_pr_cache",
            db.lock_wait_us = tracing::field::Empty,
            seq = tracing::field::Empty,
            changed = true
        );
        let _g = span.enter();
        let (mut conn, wait_us) = self.lock_timed();
        span.record("db.lock_wait_us", wait_us);
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        Self::write_pr_cache_row(&tx, rec)?;
        let key = format!("local::{}::{}", rec.root, rec.branch);
        let payload = serde_json::to_value(rec)?;
        let ts = now_ms();
        let seq = Self::append_event_tx(&tx, "upsert_pr_cache", &key, &payload, ts)?;
        tx.commit()?;
        let ev = EventLogEntry {
            seq,
            kind: "upsert_pr_cache".to_string(),
            entity_id: key,
            payload,
            created_at: ts,
        };
        self.cache_write().push_event(ev.clone());
        span.record("seq", seq);
        Ok(ev)
    }

    fn write_pr_cache_row(
        tx: &rusqlite::Transaction<'_>,
        rec: &PrInfoRecord,
    ) -> Result<(), StoreError> {
        let mut stmt = tx.prepare_cached(
            "INSERT INTO pr_cache(root, branch, checked_at, none, number, title, url, state, is_draft, head_ref_name, base_ref_name, additions, deletions)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
             ON CONFLICT(root, branch) DO UPDATE SET
                checked_at = excluded.checked_at,
                none = excluded.none,
                number = excluded.number,
                title = excluded.title,
                url = excluded.url,
                state = excluded.state,
                is_draft = excluded.is_draft,
                head_ref_name = excluded.head_ref_name,
                base_ref_name = excluded.base_ref_name,
                additions = excluded.additions,
                deletions = excluded.deletions",
        )?;
        stmt.execute(params![
            rec.root,
            rec.branch,
            rec.checked_at,
            if rec.none { 1 } else { 0 },
            rec.number,
            rec.title,
            rec.url,
            rec.state,
            rec.is_draft.map(|b| if b { 1 } else { 0 }),
            rec.head_ref_name,
            rec.base_ref_name,
            rec.additions,
            rec.deletions,
        ])?;
        Ok(())
    }

    pub fn upsert_pr_cache_if_changed_with_bus(
        &self,
        core_id: &str,
        rec: &PrInfoRecord,
        events: Option<&EventBus>,
    ) -> Result<(PrInfoRecord, bool, Option<EventLogEntry>), StoreError> {
        let span = tracing::info_span!(
            "store.upsert_pr_cache",
            db.lock_wait_us = tracing::field::Empty,
            seq = tracing::field::Empty,
            changed = tracing::field::Empty
        );
        let _g = span.enter();
        let key = format!("local::{}::{}", rec.root, rec.branch);
        let (mut conn, wait_us) = self.lock_timed();
        span.record("db.lock_wait_us", wait_us);
        let existing = {
            let mut stmt = conn.prepare_cached(
                "SELECT root, branch, checked_at, none, number, title, url, state, is_draft, head_ref_name, base_ref_name, additions, deletions
                 FROM pr_cache WHERE root = ?1 AND branch = ?2",
            )?;
            stmt.query_row(params![rec.root, rec.branch], Self::row_to_pr_record)
                .optional()?
        };
        if let Some(mut cur) = existing
            && cur.semantic_eq(rec)
        {
            let mem_prev = self
                .cache_read()
                .pr_checked_at
                .get(&key)
                .copied()
                .unwrap_or(0);
            let effective_checked_at = cur.checked_at.max(mem_prev).max(rec.checked_at);
            if effective_checked_at > cur.checked_at.max(mem_prev) {
                self.cache_write()
                    .update_pr_checked_at_in_place(&key, effective_checked_at);
            }
            cur.checked_at = effective_checked_at;
            span.record("changed", false);
            return Ok((cur, false, None));
        }
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        Self::write_pr_cache_row(&tx, rec)?;
        let payload = serde_json::to_value(rec)?;
        let ts = now_ms();
        let seq = Self::append_event_tx(&tx, "upsert_pr_cache", &key, &payload, ts)?;
        tx.commit()?;
        let ev = EventLogEntry {
            seq,
            kind: "upsert_pr_cache".to_string(),
            entity_id: key,
            payload,
            created_at: ts,
        };
        self.cache_write().push_event(ev.clone());
        self.publish_event_under_lock(events, core_id, &ev);
        span.record("seq", seq);
        span.record("changed", true);
        Ok((rec.clone(), true, Some(ev)))
    }

    #[cfg(test)]
    pub fn upsert_pr_cache_if_changed(
        &self,
        rec: &PrInfoRecord,
    ) -> Result<(PrInfoRecord, bool, Option<EventLogEntry>), StoreError> {
        self.upsert_pr_cache_if_changed_with_bus("", rec, None)
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn touch_pr_cache_checked_at(
        &self,
        root: &str,
        branch: &str,
        checked_at: i64,
    ) -> Result<(), StoreError> {
        let key = format!("local::{}::{}", root, branch);
        self.cache_write()
            .update_pr_checked_at_in_place(&key, checked_at);
        Ok(())
    }

    pub fn checkpoint_and_vacuum(&self, truncate: bool) -> Result<(), StoreError> {
        let conn = self.conn_lock();
        let mode = if truncate { "TRUNCATE" } else { "PASSIVE" };
        conn.execute_batch(&format!(
            "PRAGMA incremental_vacuum(64);
             PRAGMA optimize;
             PRAGMA wal_checkpoint({mode});"
        ))?;
        Ok(())
    }

    pub fn prune_stale_caches(
        &self,
        active_folders: &HashSet<String>,
        now_ms: i64,
    ) -> Result<usize, StoreError> {
        const NON_GIT_TTL_MS: i64 = 10 * 60 * 1000;
        const MISSING_DIR_TTL_MS: i64 = 5 * 60 * 1000;
        const INACTIVE_GIT_TTL_MS: i64 = 7 * 24 * 3600 * 1000;
        const NEGATIVE_PR_TTL_MS: i64 = 24 * 3600 * 1000;

        // Phase 1: Collect candidate paths under short lock without performing filesystem I/O.
        let probe_candidates: Vec<String> = {
            let tables = self.cached_tables_for_snapshot()?;
            let mem = self.cache_read();
            let mut candidates = Vec::new();
            for rec in tables.git_cache.values() {
                let key = format!("local::{}", rec.cwd);
                let eff_checked_at = rec
                    .checked_at
                    .max(mem.git_checked_at.get(&key).copied().unwrap_or(0));
                let is_active = active_folders.contains(&rec.cwd)
                    || rec
                        .canonical_cwd
                        .as_deref()
                        .is_some_and(|c| active_folders.contains(c));
                if is_active {
                    continue;
                }
                let age = now_ms - eff_checked_at;
                let needs_probe = if !rec.is_git {
                    (60_000..NON_GIT_TTL_MS).contains(&age)
                } else {
                    (MISSING_DIR_TTL_MS..INACTIVE_GIT_TTL_MS).contains(&age)
                };
                if needs_probe {
                    candidates.push(rec.cwd.clone());
                }
            }
            candidates
        };

        // Phase 2: Probe directory existence outside any SQLite or in-memory cache lock.
        let mut missing_cwds: HashSet<String> = HashSet::new();
        for cwd in probe_candidates {
            if !Path::new(&cwd).exists() {
                missing_cwds.insert(cwd);
            }
        }

        // Phase 3: Revalidate freshness and active status inside a short transaction without FS I/O.
        let (mut conn, _) = self.lock_timed();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let git_rows = Self::list_git_cache_conn(&tx)?;
        let (stale_git, active_roots): (Vec<String>, HashSet<String>) = {
            let mem = self.cache_read();
            let mut to_del = Vec::new();
            let mut roots = HashSet::new();
            for rec in git_rows.values() {
                let key = format!("local::{}", rec.cwd);
                let eff_checked_at = rec
                    .checked_at
                    .max(mem.git_checked_at.get(&key).copied().unwrap_or(0));
                let is_active = active_folders.contains(&rec.cwd)
                    || rec
                        .canonical_cwd
                        .as_deref()
                        .is_some_and(|c| active_folders.contains(c));
                let age = now_ms - eff_checked_at;
                let dead = if is_active {
                    false
                } else if !rec.is_git {
                    age >= NON_GIT_TTL_MS || (age >= 60_000 && missing_cwds.contains(&rec.cwd))
                } else {
                    age >= INACTIVE_GIT_TTL_MS
                        || (age >= MISSING_DIR_TTL_MS && missing_cwds.contains(&rec.cwd))
                };
                if dead {
                    to_del.push(rec.cwd.clone());
                } else if rec.is_git && !rec.root.is_empty() {
                    roots.insert(rec.root.clone());
                }
            }
            (to_del, roots)
        };

        let mut removed = 0usize;
        if !stale_git.is_empty() {
            let mut stmt = tx.prepare_cached("DELETE FROM git_cache WHERE cwd = ?1")?;
            for cwd in &stale_git {
                removed += stmt.execute(params![cwd])?;
            }
        }

        let pr_rows = Self::list_pr_cache_conn(&tx)?;
        let stale_prs: Vec<(String, String)> = {
            let mem = self.cache_read();
            pr_rows
                .values()
                .filter_map(|rec| {
                    let key = format!("local::{}::{}", rec.root, rec.branch);
                    let eff_checked_at = rec
                        .checked_at
                        .max(mem.pr_checked_at.get(&key).copied().unwrap_or(0));
                    let root_active = active_roots.contains(&rec.root);
                    let dead = (!root_active && now_ms - eff_checked_at >= INACTIVE_GIT_TTL_MS)
                        || (!root_active
                            && rec.none
                            && now_ms - eff_checked_at >= NEGATIVE_PR_TTL_MS)
                        || (rec.none && now_ms - eff_checked_at >= INACTIVE_GIT_TTL_MS);
                    dead.then(|| (rec.root.clone(), rec.branch.clone()))
                })
                .collect()
        };
        if !stale_prs.is_empty() {
            let mut stmt =
                tx.prepare_cached("DELETE FROM pr_cache WHERE root = ?1 AND branch = ?2")?;
            for (root, branch) in &stale_prs {
                removed += stmt.execute(params![root, branch])?;
            }
        }

        tx.commit()?;
        if removed > 0 || !stale_git.is_empty() || !stale_prs.is_empty() {
            let mut cache = self.cache_write();
            for cwd in stale_git {
                cache.git_checked_at.remove(&format!("local::{cwd}"));
            }
            for (root, branch) in stale_prs {
                cache
                    .pr_checked_at
                    .remove(&format!("local::{root}::{branch}"));
            }
            if removed > 0 {
                cache.invalidate_tables();
            }
        }
        Ok(removed)
    }

    pub fn sync_since_cached(&self, after_seq: i64) -> Result<CachedSyncOutcome, StoreError> {
        let span = tracing::info_span!(
            "store.sync_since",
            db.lock_wait_us = tracing::field::Empty,
            cache_hit = tracing::field::Empty,
            after_seq = after_seq,
            events_count = tracing::field::Empty,
            reset_required = tracing::field::Empty
        );
        let _g = span.enter();
        {
            let cache = self.cache_read();
            let head_seq = cache.head_seq;
            if after_seq == head_seq {
                span.record("db.lock_wait_us", 0_i64);
                span.record("cache_hit", true);
                span.record("events_count", 0_i64);
                span.record("reset_required", false);
                return Ok(CachedSyncOutcome::Delta {
                    head_seq,
                    events: Vec::new(),
                });
            }
            let can_delta = match cache.events.front().map(|e| e.seq) {
                Some(oldest) => after_seq >= oldest.saturating_sub(1) && after_seq <= head_seq,
                None => after_seq == 0 && head_seq == 0,
            };
            if can_delta {
                let idx = cache.events.partition_point(|e| e.seq <= after_seq);
                let events: Vec<EventLogEntry> = cache.events.range(idx..).cloned().collect();
                span.record("db.lock_wait_us", 0_i64);
                span.record("cache_hit", true);
                span.record("reset_required", false);
                span.record("events_count", events.len() as i64);
                return Ok(CachedSyncOutcome::Delta { head_seq, events });
            }
        }
        let (tables, wait_us, cache_hit) = self.load_or_get_tables_inner()?;
        span.record("db.lock_wait_us", wait_us);
        span.record("cache_hit", cache_hit);
        span.record("reset_required", true);
        span.record("events_count", 0_i64);
        Ok(CachedSyncOutcome::FullSnapshotRequired { tables })
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn sync_since(
        &self,
        core_id: &str,
        after_seq: i64,
        machines: Vec<Value>,
        cleanup: Value,
    ) -> Result<SyncSinceOutcome, StoreError> {
        match self.sync_since_cached(after_seq)? {
            CachedSyncOutcome::Delta { head_seq, events } => {
                Ok(SyncSinceOutcome::Delta { head_seq, events })
            }
            CachedSyncOutcome::FullSnapshotRequired { tables } => {
                Ok(SyncSinceOutcome::FullSnapshotRequired {
                    snapshot: Box::new(MachineStateSnapshot {
                        core_id: core_id.to_string(),
                        machine: None,
                        head_seq: tables.head_seq,
                        projects: tables.projects.clone(),
                        sessions: Self::project_tables_to_sessions(&tables, now_ms()),
                        settings: tables.settings.clone(),
                        settings_overrides: tables.settings_overrides.clone(),
                        fleet_settings: tables.fleet_settings.clone(),
                        git_cache: tables.git_cache.clone(),
                        pr_cache: tables.pr_cache.clone(),
                        machines,
                        cleanup,
                        deleted_tabs: tables.deleted_tabs.clone(),
                        deleted_projects: tables.deleted_projects.clone(),
                        history: None,
                        active_handoffs: self.list_active_handoff_transfers().unwrap_or_default(),
                    }),
                })
            }
        }
    }

    pub fn import_legacy_if_needed(&self, app_home: &Path) -> Result<bool, StoreError> {
        if self.get_meta("legacy_imported")?.as_deref() == Some("1") {
            return Ok(false);
        }
        let has_existing = !self.list_sessions()?.is_empty() || !self.list_projects()?.is_empty();
        if has_existing {
            self.set_meta("legacy_imported", "1")?;
            return Ok(false);
        }

        let mut imported_any = false;
        let shared_path = app_home.join("shared.json");
        if shared_path.is_file()
            && let Ok(raw) = fs::read_to_string(&shared_path)
            && let Ok(parsed) = serde_json::from_str::<Value>(&raw)
            && let Some(keep_state) = parsed.get("keep.state")
        {
            if let Some(projects) = keep_state.get("projects").and_then(|x| x.as_object()) {
                for (k, v) in projects {
                    if let Some(machine) = v.get("machine").and_then(|m| m.as_str())
                        && !machine.trim().is_empty()
                        && machine != "local"
                    {
                        continue;
                    }
                    let folder = v
                        .get("folder")
                        .and_then(|x| x.as_str())
                        .unwrap_or("")
                        .to_string();
                    if folder.is_empty() {
                        continue;
                    }
                    let rec = ProjectRecord {
                        key: k.clone(),
                        folder,
                        machine: None,
                        name: v
                            .get("name")
                            .and_then(|x| x.as_str())
                            .unwrap_or("Project")
                            .to_string(),
                        custom_name: v
                            .get("customName")
                            .and_then(|x| x.as_bool())
                            .unwrap_or(false),
                        color: v.get("color").and_then(|x| x.as_str()).map(str::to_string),
                        custom_color: v
                            .get("customColor")
                            .and_then(|x| x.as_bool())
                            .unwrap_or(false),
                        favicon_path: v
                            .get("faviconPath")
                            .and_then(|x| x.as_str())
                            .unwrap_or("")
                            .to_string(),
                        favicon_checked_at: v
                            .get("faviconCheckedAt")
                            .and_then(|x| x.as_i64())
                            .unwrap_or(0),
                        icon: v
                            .get("icon")
                            .and_then(|x| x.as_str())
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .map(str::to_string),
                        sort_order: v.get("sortOrder").and_then(|x| x.as_i64()).unwrap_or(0) as i32,
                        created_at: v
                            .get("createdAt")
                            .and_then(|x| x.as_i64())
                            .unwrap_or_else(now_ms),
                        updated_at: v
                            .get("updatedAt")
                            .and_then(|x| x.as_i64())
                            .unwrap_or_else(now_ms),
                        archived_at: None,
                    };
                    let _ = self.upsert_project(&rec);
                    imported_any = true;
                }
            }

            if let Some(threads) = keep_state.get("threads").and_then(|x| x.as_object()) {
                for (tid, v) in threads {
                    if let Some(snap_m) = v.pointer("/snapshot/machine").and_then(|m| m.as_str())
                        && !snap_m.trim().is_empty()
                        && snap_m != "local"
                    {
                        continue;
                    }
                    let created_at = v
                        .get("createdAt")
                        .and_then(|x| x.as_i64())
                        .unwrap_or_else(now_ms);
                    let updated_at = v
                        .get("updatedAt")
                        .and_then(|x| x.as_i64())
                        .unwrap_or(created_at);
                    let settled = v.get("settled").and_then(|x| x.as_bool()).unwrap_or(false);
                    let id = v
                        .get("id")
                        .and_then(|x| x.as_str())
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or(tid.as_str())
                        .to_string();
                    let row = StoredSessionRow {
                        id: id.clone(),
                        space_id: v
                            .get("spaceId")
                            .and_then(|x| x.as_str())
                            .unwrap_or("")
                            .to_string(),
                        workspace_folder: String::new(),
                        title: v
                            .get("title")
                            .and_then(|x| x.as_str())
                            .unwrap_or("")
                            .to_string(),
                        title_source: v
                            .get("titleSource")
                            .and_then(|x| x.as_str())
                            .unwrap_or("auto")
                            .to_string(),
                        last_seen_tab_name: String::new(),
                        jsonl_title: String::new(),
                        jsonl_title_checked_at: 0,
                        session_discovery_checked_at: 0,
                        created_at,
                        updated_at,
                        last_activity_at: v
                            .get("lastActivityAt")
                            .and_then(|x| x.as_i64())
                            .unwrap_or(updated_at),
                        shelf_state: if settled {
                            "settled".into()
                        } else {
                            "active".into()
                        },
                        activated_at: None,
                        pinned_at: None,
                        settled_at: if settled { Some(updated_at) } else { None },
                        settled_reason: if settled { Some("manual".into()) } else { None },
                        settled_active_anchor: None,
                        snoozed_at: None,
                        snoozed_until: None,
                        archived_at: None,
                        child_baseline: None,
                        dormant: v.get("unloaded").and_then(|x| x.as_bool()).unwrap_or(false),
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
                    };
                    let agg = SessionAggregate::from_persisted_row(row);
                    let _ = self.upsert_session(&agg);
                    imported_any = true;
                }
            }
        }

        let settings_path = app_home.join("keep-settings.json");
        if settings_path.is_file()
            && let Ok(raw) = fs::read_to_string(&settings_path)
            && let Ok(parsed) = serde_json::from_str::<Value>(&raw)
            && let Some(obj) = parsed.as_object()
        {
            let mut patch = Map::new();
            for &k in SYNCED_SETTINGS_KEYS {
                if let Some(val) = obj.get(k) {
                    patch.insert(k.to_string(), val.clone());
                }
            }
            if let Some(local_ms) = obj
                .get("machineSettings")
                .and_then(|m| m.get("local"))
                .and_then(|x| x.as_object())
            {
                for (k, val) in local_ms {
                    patch.insert(k.clone(), val.clone());
                }
            }
            if !patch.is_empty() {
                let _ = self.update_settings_patch(&patch);
                imported_any = true;
            }
        }

        self.set_meta("legacy_imported", "1")?;
        Ok(imported_any)
    }

    pub fn upsert_handoff_transfer(
        &self,
        transfer: &HandoffTransferView,
    ) -> Result<(), StoreError> {
        let json_str = serde_json::to_string(transfer)?;
        let conn = self.conn_lock();
        let mut stmt = conn.prepare_cached(
            "INSERT INTO handoff_transfers(
                id, src_tab_id, src_machine, target_machine, status, stage_idx, updated_at_ms, transfer_json
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(id) DO UPDATE SET
                status = excluded.status,
                stage_idx = excluded.stage_idx,
                updated_at_ms = excluded.updated_at_ms,
                transfer_json = excluded.transfer_json",
        )?;
        stmt.execute(params![
            transfer.id,
            transfer.src_tab_id,
            transfer.src_machine,
            transfer.target_machine,
            transfer.status,
            i64::from(transfer.stage_idx),
            transfer.updated_at_ms,
            json_str,
        ])?;
        Ok(())
    }

    pub fn get_handoff_transfer(
        &self,
        id: &str,
    ) -> Result<Option<HandoffTransferView>, StoreError> {
        let conn = self.conn_lock();
        let mut stmt =
            conn.prepare_cached("SELECT transfer_json FROM handoff_transfers WHERE id = ?1")?;
        let raw: Option<String> = stmt.query_row(params![id], |r| r.get(0)).optional()?;
        Ok(raw.and_then(|s| serde_json::from_str::<HandoffTransferView>(&s).ok()))
    }

    pub fn list_active_handoff_transfers(&self) -> Result<Vec<HandoffTransferView>, StoreError> {
        let conn = self.conn_lock();
        let mut stmt = conn.prepare_cached(
            "SELECT transfer_json FROM handoff_transfers
             WHERE status IN ('queued_busy', 'running', 'staged', 'activated', 'failed')
             ORDER BY updated_at_ms DESC
             LIMIT 32",
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        let mut out = Vec::new();
        for res in rows {
            if let Ok(tr) = serde_json::from_str::<HandoffTransferView>(&res?) {
                out.push(tr);
            }
        }
        Ok(out)
    }

    fn query_handoff_transfers(
        &self,
        sql: &str,
        params: impl rusqlite::Params,
    ) -> Result<Vec<HandoffTransferView>, StoreError> {
        let conn = self.conn_lock();
        let mut stmt = conn.prepare_cached(sql)?;
        let rows = stmt.query_map(params, |r| r.get::<_, String>(0))?;
        let mut out = Vec::new();
        for raw in rows {
            if let Ok(tr) = serde_json::from_str(&raw?) {
                out.push(tr);
            }
        }
        Ok(out)
    }

    pub fn list_failed_handoff_transfers(&self) -> Result<Vec<HandoffTransferView>, StoreError> {
        self.query_handoff_transfers(
            "SELECT transfer_json FROM handoff_transfers WHERE status = 'failed'",
            [],
        )
    }

    /// The handoffs of the same source thread that were started after `tr`.
    pub fn later_handoff_transfers(
        &self,
        tr: &HandoffTransferView,
    ) -> Result<Vec<HandoffTransferView>, StoreError> {
        self.query_handoff_transfers(
            "SELECT transfer_json FROM handoff_transfers
             WHERE src_tab_id = ?1 AND src_machine = ?2
               AND rowid > (SELECT rowid FROM handoff_transfers WHERE id = ?3)
             ORDER BY rowid DESC",
            params![tr.src_tab_id, tr.src_machine, tr.id],
        )
    }

    /// Stores the end of a failed handoff. False when it is not failed any more.
    pub fn end_failed_handoff_transfer(
        &self,
        tr: &HandoffTransferView,
    ) -> Result<bool, StoreError> {
        let json_str = serde_json::to_string(tr)?;
        let changed = self.conn_lock().execute(
            "UPDATE handoff_transfers SET status = ?2, updated_at_ms = ?3, transfer_json = ?4
             WHERE id = ?1 AND status = 'failed'",
            params![tr.id, tr.status, tr.updated_at_ms, json_str],
        )?;
        Ok(changed > 0)
    }

    pub fn list_handoff_transfers(&self) -> Result<Vec<HandoffTransferView>, StoreError> {
        let conn = self.conn_lock();
        let mut stmt = conn.prepare_cached(
            "SELECT transfer_json FROM handoff_transfers ORDER BY updated_at_ms DESC LIMIT 64",
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        let mut out = Vec::new();
        for res in rows {
            if let Ok(tr) = serde_json::from_str::<HandoffTransferView>(&res?) {
                out.push(tr);
            }
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::write_atomic_private;
    #[cfg(unix)]
    use crate::domain::project::canonical_project_identity;
    use tempfile::TempDir;

    #[cfg(unix)]
    #[test]
    fn project_alias_reconciliation_preserves_state_and_is_idempotent() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let real = root.join("a-real");
        let alias = root.join("z-alias");
        fs::create_dir(&real).unwrap();
        let (real_key, real_folder) = canonical_project_identity(real.to_str().unwrap()).unwrap();
        let (alias_key, alias_folder) =
            canonical_project_identity(alias.to_str().unwrap()).unwrap();
        let store = Store::open_in_memory().unwrap();
        let make_project = |key: String, folder: String, custom: bool, order| ProjectRecord {
            key,
            folder,
            machine: None,
            name: if custom { "Saved" } else { "real" }.into(),
            custom_name: custom,
            color: Some(if custom { "#abcdef" } else { "#112233" }.into()),
            custom_color: custom,
            favicon_path: String::new(),
            favicon_checked_at: 0,
            icon: None,
            sort_order: order,
            created_at: i64::from(order),
            updated_at: 42,
            archived_at: None,
        };
        store
            .upsert_project(&make_project(real_key.clone(), real_folder, false, 2))
            .unwrap();
        store
            .upsert_project(&make_project(alias_key.clone(), alias_folder, true, 1))
            .unwrap();
        store
            .upsert_git_cache(&GitInfoRecord {
                cwd: alias.to_str().unwrap().into(),
                checked_at: now_ms(),
                ..Default::default()
            })
            .unwrap();
        let override_alias = root.join("b-alias-without-project");
        let override_key = format!("local::{}", override_alias.display());
        store
            .update_settings_patch(
                json!({
                    "projectOrder": [&alias_key, &real_key],
                    "projectCleanupOverrides": {
                        (&alias_key): { "mode": "off" },
                        (&override_key): { "mode": "custom", "worktreeOnDelete": true },
                        (real.to_str().unwrap()): { "mode": "custom", "worktreeOnDelete": true },
                    },
                    "projectGitAutoFetchOverrides": {
                        (&override_key): { "mode": "custom", "minutes": 3 }
                    },
                })
                .as_object()
                .unwrap(),
            )
            .unwrap();
        std::os::unix::fs::symlink(&real, &override_alias).unwrap();
        std::os::unix::fs::symlink(&real, &alias).unwrap();
        let cleanup_rule = |settings: &Map<String, Value>| {
            crate::domain::settings::resolve_project_cleanup_rule(
                &settings["worktreeCleanup"],
                settings,
                &[real.to_str().unwrap()],
            )
        };
        let previous_rule = cleanup_rule(&store.get_settings_map().unwrap());
        assert_eq!(previous_rule["mode"], "off");
        let before = store.head_seq().unwrap();
        store.reconcile_project_aliases("test", None, None).unwrap();
        let projects = store.list_projects().unwrap();
        assert_eq!(projects.len(), 1);
        let project = &projects[&real_key];
        assert_eq!(project.name, "Saved");
        assert_eq!(project.color.as_deref(), Some("#abcdef"));
        assert_eq!((project.created_at, project.sort_order), (1, 1));
        assert_eq!(
            store
                .get_git_cache(alias.to_str().unwrap())
                .unwrap()
                .unwrap()
                .canonical_cwd
                .as_deref(),
            real.to_str(),
        );
        let settings = store.get_settings_map().unwrap();
        assert_eq!(settings["projectOrder"], json!([&real_key]));
        assert_eq!(cleanup_rule(&settings), previous_rule);
        assert_eq!(
            settings["projectCleanupOverrides"][&real_key]["mode"],
            "off"
        );
        let stored_fetch_rules: String = store
            .conn_lock()
            .query_row(
                "SELECT value_json FROM machine_settings WHERE key = 'projectGitAutoFetchOverrides'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        let fetch_rules = json!({ (&real_key): { "mode": "custom", "minutes": 3 } });
        assert_eq!(
            serde_json::from_str::<Value>(&stored_fetch_rules).unwrap(),
            fetch_rules
        );
        assert_eq!(settings["projectGitAutoFetchOverrides"], fetch_rules);
        assert!(!store.list_deleted_projects().unwrap().contains(&alias_key));
        let after = store.head_seq().unwrap();
        assert_eq!(after - before, 4);
        store.reconcile_project_aliases("test", None, None).unwrap();
        assert_eq!(store.head_seq().unwrap(), after);

        // A lossy display path can collide without the underlying directories matching.
        let slash_path = root.join("slash/nested");
        let literal_path = root.join(r"slash\nested");
        let moved_path = root.join("x-moved");
        fs::create_dir_all(&slash_path).unwrap();
        fs::create_dir(&literal_path).unwrap();
        std::os::unix::fs::symlink(&literal_path, &moved_path).unwrap();
        let (slash_key, slash_folder) =
            canonical_project_identity(slash_path.to_str().unwrap()).unwrap();
        let moved_folder = moved_path.to_str().unwrap().to_owned();
        let moved_key = format!("local::{moved_folder}");
        store
            .upsert_project(&make_project(slash_key.clone(), slash_folder, false, 2))
            .unwrap();
        store
            .upsert_project(&make_project(moved_key.clone(), moved_folder, true, 3))
            .unwrap();
        store.reconcile_project_aliases("test", None, None).unwrap();
        let projects = store.list_projects().unwrap();
        assert_eq!(projects.len(), 3);
        assert_eq!(projects[&slash_key].name, "real");
        assert_eq!(projects[&moved_key].name, "Saved");

        let safe_alias = root.join("z-safe-alias");
        let safe_folder = safe_alias.to_str().unwrap();
        let safe_key = format!("local::{safe_folder}");
        store
            .upsert_project(&make_project(
                safe_key.clone(),
                safe_folder.into(),
                false,
                4,
            ))
            .unwrap();
        std::os::unix::fs::symlink(&slash_path, &safe_alias).unwrap();
        let raw_overrides = json!({
            (&moved_key): { "mode": "custom", "worktreeOnDelete": true },
            (&safe_key): { "mode": "off" },
        });
        store
            .conn_lock()
            .execute(
                "UPDATE machine_settings SET value_json = ?1 WHERE key = 'projectCleanupOverrides'",
                [raw_overrides.to_string()],
            )
            .unwrap();
        store.cache_write().invalidate_tables();
        let before = store.get_settings_map().unwrap();
        assert_eq!(before["projectCleanupOverrides"][&slash_key]["mode"], "off");
        store.reconcile_project_aliases("test", None, None).unwrap();
        assert!(!store.list_projects().unwrap().contains_key(&safe_key));
        assert_eq!(store.get_settings_map().unwrap(), before);
    }

    fn mk_session(id: &str, title: &str) -> SessionAggregate {
        SessionAggregate::from_persisted_row(StoredSessionRow {
            id: id.into(),
            space_id: "sp1".into(),
            workspace_folder: String::new(),
            title: title.into(),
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
        })
    }

    #[test]
    fn sqlite_wal_crud_and_sync_since() {
        let dir = TempDir::new().unwrap();
        let store = Store::open(&dir.path().join("state.db")).unwrap();
        let cid = store.ensure_local_core_id(Some("core-1")).unwrap();
        assert_eq!(cid, "core-1");

        let p = ProjectRecord {
            key: "local::/repo".into(),
            folder: "/repo".into(),
            machine: None,
            name: "repo".into(),
            custom_name: false,
            color: Some("#3B82F6".into()),
            custom_color: false,
            favicon_path: String::new(),
            favicon_checked_at: 0,
            icon: None,
            sort_order: 0,
            created_at: 100,
            updated_at: 100,
            archived_at: None,
        };
        let (s1, _) = store.upsert_project(&p).unwrap();
        assert_eq!(s1, 1);

        let agg = SessionAggregate::from_persisted_row(StoredSessionRow {
            id: "tab_1".into(),
            space_id: "sp_1".into(),
            workspace_folder: String::new(),
            title: "Fix protocol".into(),
            title_source: "manual".into(),
            last_seen_tab_name: String::new(),
            jsonl_title: String::new(),
            jsonl_title_checked_at: 0,
            session_discovery_checked_at: 0,
            created_at: 100,
            updated_at: 100,
            last_activity_at: 100,
            shelf_state: "settled".into(),
            activated_at: None,
            pinned_at: None,
            settled_at: Some(200),
            settled_reason: Some("manual".into()),
            settled_active_anchor: None,
            snoozed_at: None,
            snoozed_until: None,
            archived_at: None,
            child_baseline: None,
            dormant: true,
            unloaded_at: Some(250),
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
            seen_turn: 2,
            last_turn: 2,
            turn_starts: 0,
            snapshot: Some(SessionSnapshot {
                tab_id: "tab_1".into(),
                agent: "claude".into(),
                transcript_id: "sess-abc".into(),
                transcript_file: "/tmp/sess.jsonl".into(),
                transcript_file_exists: true,
                cwd: "/repo".into(),
                branch: Some("main".into()),
                title: "Fix protocol".into(),
                preview_lines: vec!["line 1".into(), "line 2".into()],
                captured_at: 250,
                ..Default::default()
            }),
            last_known_agent: None,
            live_agent: None,
            transcript_id: None,
            transcript_file: None,
            agent_started_at_ms: None,
            handoff_lineage: None,
            handoff_banner: None,
            revision: 0,
        });
        let (_, _, ev2) = store.upsert_session(&agg).unwrap();
        assert_eq!(ev2.seq, 2);

        match store.sync_since("core-1", 1, vec![], json!({})).unwrap() {
            SyncSinceOutcome::Delta { head_seq, events } => {
                assert_eq!(head_seq, 2);
                assert_eq!(events.len(), 1);
                assert_eq!(events[0].seq, 2);
                assert_eq!(events[0].kind, "upsert_session");
            }
            _ => panic!("Expected Delta"),
        }

        // Deleting session cascades snapshot
        let ev3 = store.delete_session("tab_1").unwrap().unwrap();
        assert_eq!(ev3.seq, 3);
        assert!(store.get_session("tab_1").unwrap().is_none());
    }

    #[test]
    fn legacy_json_one_time_import() {
        let dir = TempDir::new().unwrap();
        let app_home = dir.path().join("herdr-app");
        let shared = json!({
            "keep.state": {
                "projects": {
                    "local::/tmp/demo": { "folder": "/tmp/demo", "name": "Demo", "color": "#112233" }
                },
                "threads": {
                    "tab_x": {
                        "id": "tab_x",
                        "spaceId": "sp_x",
                        "title": "Migrated thread",
                        "titleSource": "manual",
                        "settled": true,
                        "createdAt": 10,
                        "updatedAt": 20
                    }
                }
            }
        });
        write_atomic_private(
            &app_home.join("shared.json"),
            serde_json::to_string(&shared).unwrap().as_bytes(),
        )
        .unwrap();
        let keep_settings = json!({
            "unloadGraceSeconds": 25,
            "language": "ko"
        });
        write_atomic_private(
            &app_home.join("keep-settings.json"),
            serde_json::to_string(&keep_settings).unwrap().as_bytes(),
        )
        .unwrap();

        let store = Store::open_in_memory().unwrap();
        let imported = store.import_legacy_if_needed(&app_home).unwrap();
        assert!(imported);
        assert!(
            store
                .list_projects()
                .unwrap()
                .contains_key("local::/tmp/demo")
        );
        assert_eq!(
            store.get_session("tab_x").unwrap().unwrap().0.title(),
            "Migrated thread"
        );
        let sm = store.get_settings_map().unwrap();
        assert_eq!(
            sm.get("unloadGraceSeconds").and_then(|v| v.as_i64()),
            Some(25)
        );
        // Second call is no-op
        assert!(!store.import_legacy_if_needed(&app_home).unwrap());
    }

    #[test]
    fn point_lookups_match_list_and_skip_archived_projects() {
        let store = Store::open_in_memory().unwrap();
        let active = ProjectRecord {
            key: "local::/tmp/a".into(),
            folder: "/tmp/a".into(),
            machine: None,
            name: "A".into(),
            custom_name: false,
            color: Some("#112233".into()),
            custom_color: false,
            favicon_path: "".into(),
            favicon_checked_at: 0,
            icon: None,
            sort_order: 0,
            created_at: 1,
            updated_at: 1,
            archived_at: None,
        };
        let archived = ProjectRecord {
            key: "local::/tmp/b".into(),
            archived_at: Some(99),
            ..active.clone()
        };
        store.upsert_project(&active).unwrap();
        store.upsert_project(&archived).unwrap();

        assert_eq!(store.get_project("local::/tmp/a").unwrap(), Some(active));
        assert_eq!(store.get_project("local::/tmp/b").unwrap(), None);
        assert_eq!(store.get_project("missing").unwrap(), None);
    }

    #[test]
    fn sync_since_ring_buffer_parity_across_overflow_and_reopen() {
        let dir = TempDir::new().unwrap();
        let db_path = dir.path().join("store.db");
        let total = EVENT_LOG_RING_LIMIT + 5;
        let ring = EVENT_LOG_RING_LIMIT as usize;
        {
            let store = Store::open(&db_path).unwrap();
            for i in 1..=total {
                let agg = mk_session(&format!("tab_{i}"), &format!("T{i}"));
                store.upsert_session(&agg).unwrap();
            }
            assert_eq!(store.head_seq().unwrap(), total);
            match store.sync_since("c", 5, vec![], json!({})).unwrap() {
                SyncSinceOutcome::Delta { head_seq, events } => {
                    assert_eq!(head_seq, total);
                    assert_eq!(events.len(), ring);
                    assert_eq!(events[0].seq, 6);
                }
                _ => panic!("expected delta from seq 5"),
            }
            match store.sync_since("c", 4, vec![], json!({})).unwrap() {
                SyncSinceOutcome::FullSnapshotRequired { snapshot } => {
                    assert_eq!(snapshot.head_seq, total);
                    assert_eq!(snapshot.sessions.len(), total as usize);
                }
                _ => panic!("expected full snapshot for seq 4"),
            }
        }
        // Reopen from disk and verify cache hydration matches SQLite
        let reopened = Store::open(&db_path).unwrap();
        match reopened.sync_since("c", 5, vec![], json!({})).unwrap() {
            SyncSinceOutcome::Delta { head_seq, events } => {
                assert_eq!(head_seq, total);
                assert_eq!(events.len(), ring);
                assert_eq!(events[0].seq, 6);
            }
            _ => panic!("expected delta after reopen"),
        }
        match reopened.sync_since("c", total, vec![], json!({})).unwrap() {
            SyncSinceOutcome::Delta { head_seq, events } => {
                assert_eq!(head_seq, total);
                assert!(events.is_empty());
            }
            _ => panic!("expected empty delta at head_seq"),
        }
    }

    #[test]
    fn git_and_pr_if_changed_dedup_and_invalidate_snapshot_cache() {
        let store = Store::open_in_memory().unwrap();
        let g1 = GitInfoRecord {
            cwd: "/tmp/repo".into(),
            canonical_cwd: None,
            machine: None,
            checked_at: 100,
            is_git: true,
            root: "/tmp/repo".into(),
            common_dir: Some("/tmp/repo/.git".into()),
            branch: Some("main".into()),
            is_worktree: false,
            dirty: false,
            ahead_count: 0,
            ahead_known: true,
            ..Default::default()
        };
        let (eff1, ch1, ev1) = store.upsert_git_cache_if_changed(&g1).unwrap();
        assert!(ch1);
        assert!(ev1.is_some());
        assert_eq!(eff1.checked_at, 100);
        assert_eq!(store.head_seq().unwrap(), 1);
        assert_eq!(
            store.snapshot("c", vec![], json!({})).unwrap().git_cache["local::/tmp/repo"]
                .checked_at,
            100
        );

        // Unchanged semantics with bumped checked_at: no event appended, cache invalidated for snapshot
        let g2 = GitInfoRecord {
            checked_at: 200,
            ..g1.clone()
        };
        let (eff2, ch2, ev2) = store.upsert_git_cache_if_changed(&g2).unwrap();
        assert!(!ch2);
        assert!(ev2.is_none());
        assert_eq!(eff2.checked_at, 200);
        assert_eq!(store.head_seq().unwrap(), 1);
        assert_eq!(
            store.snapshot("c", vec![], json!({})).unwrap().git_cache["local::/tmp/repo"]
                .checked_at,
            200
        );

        // Silent touch bumps checked_at and invalidates snapshot cache
        store.touch_git_cache_checked_at("/tmp/repo", 250).unwrap();
        assert_eq!(store.head_seq().unwrap(), 1);
        assert_eq!(
            store.snapshot("c", vec![], json!({})).unwrap().git_cache["local::/tmp/repo"]
                .checked_at,
            250
        );

        // Semantic change appends event
        let g3 = GitInfoRecord {
            checked_at: 300,
            dirty: true,
            ..g1
        };
        let (_, ch3, ev3) = store.upsert_git_cache_if_changed(&g3).unwrap();
        assert!(ch3);
        assert_eq!(ev3.unwrap().seq, 2);

        // Same contract for PrInfoRecord
        let p1 = PrInfoRecord {
            root: "/tmp/repo".into(),
            branch: "main".into(),
            machine: None,
            checked_at: 100,
            none: false,
            number: Some(12),
            title: Some("PR".into()),
            url: Some("https://example/pr/12".into()),
            state: Some("OPEN".into()),
            is_draft: Some(false),
            head_ref_name: Some("main".into()),
            base_ref_name: Some("master".into()),
            additions: Some(10),
            deletions: Some(2),
        };
        assert!(store.upsert_pr_cache_if_changed(&p1).unwrap().1);
        assert_eq!(store.head_seq().unwrap(), 3);
        let p2 = PrInfoRecord {
            checked_at: 200,
            ..p1.clone()
        };
        assert!(!store.upsert_pr_cache_if_changed(&p2).unwrap().1);
        assert_eq!(store.head_seq().unwrap(), 3);
        assert_eq!(
            store.snapshot("c", vec![], json!({})).unwrap().pr_cache["local::/tmp/repo::main"]
                .checked_at,
            200
        );
        store
            .touch_pr_cache_checked_at("/tmp/repo", "main", 250)
            .unwrap();
        assert_eq!(store.head_seq().unwrap(), 3);
        assert_eq!(
            store.snapshot("c", vec![], json!({})).unwrap().pr_cache["local::/tmp/repo::main"]
                .checked_at,
            250
        );
    }

    #[test]
    fn explicit_settings_overrides_track_sparse_rows() {
        let dir = TempDir::new().unwrap();
        let store = Store::open(&dir.path().join("state.db")).unwrap();
        let snap0 = store.snapshot("c", vec![], json!({})).unwrap();
        assert!(snap0.settings_overrides.is_empty());
        assert_eq!(snap0.settings["worktreeCleanup"]["mode"], json!("custom"));

        let mut patch = Map::new();
        patch.insert("prPollSeconds".into(), json!(120));
        patch.insert("unloadGraceSeconds".into(), json!(30));
        let ev1 = store.update_settings_patch(&patch).unwrap();
        assert_eq!(
            ev1.payload.pointer("/__settingsOverrides/prPollSeconds"),
            Some(&json!(120))
        );
        let snap1 = store.snapshot("c", vec![], json!({})).unwrap();
        assert_eq!(
            snap1.settings_overrides.get("prPollSeconds"),
            Some(&json!(120))
        );
        assert!(
            !snap1
                .settings_overrides
                .contains_key("sidebarAutoSettleAfterDays")
        );

        let ev2 = store.reset_settings_keys(&["unloadGraceSeconds"]).unwrap();
        let ov2 = ev2
            .payload
            .get("__settingsOverrides")
            .unwrap()
            .as_object()
            .unwrap();
        assert!(ov2.contains_key("prPollSeconds"));
        assert!(!ov2.contains_key("unloadGraceSeconds"));
    }

    #[test]
    fn fleet_settings_uhlc_lww_tombstones_and_machine_override_layering() {
        let d1 = TempDir::new().unwrap();
        let d2 = TempDir::new().unwrap();
        let s1 = Store::open(&d1.path().join("s1.db")).unwrap();
        let s2 = Store::open(&d2.path().join("s2.db")).unwrap();

        // Store 1 sets fleet values; overrides remain empty
        let mut f1 = Map::new();
        f1.insert("unloadSettledWhenIdle".into(), json!(false));
        f1.insert("unloadGraceSeconds".into(), json!(60));
        s1.update_fleet_settings_patch_with_bus("c1", &f1, None)
            .unwrap();
        let snap1 = s1.snapshot("c1", vec![], json!({})).unwrap();
        assert!(snap1.settings_overrides.is_empty());
        assert_eq!(snap1.fleet_settings["unloadGraceSeconds"], json!(60));
        assert_eq!(snap1.settings["unloadSettledWhenIdle"], json!(false));

        // Store 2 sets a local machine override before merging fleet
        let mut m2 = Map::new();
        m2.insert("unloadGraceSeconds".into(), json!(300));
        s2.update_settings_patch(&m2).unwrap();

        let e1 = s1.list_fleet_setting_entries().unwrap();
        let (changed, _) = s2.merge_fleet_settings_with_bus("c2", &e1, None).unwrap();
        assert!(changed);
        // Re-merging identical entries is idempotent (no oscillation loop)
        let (changed_again, _) = s2.merge_fleet_settings_with_bus("c2", &e1, None).unwrap();
        assert!(!changed_again);

        let snap2 = s2.snapshot("c2", vec![], json!({})).unwrap();
        // Machine override (300) beats fleet (60); non-overridden key inherits fleet (false)
        assert_eq!(snap2.settings["unloadGraceSeconds"], json!(300));
        assert_eq!(snap2.settings["unloadSettledWhenIdle"], json!(false));

        // Resetting machine override reverts to fleet (60), not factory default (10)
        s2.reset_settings_keys(&["unloadGraceSeconds"]).unwrap();
        let snap2_after = s2.snapshot("c2", vec![], json!({})).unwrap();
        assert_eq!(snap2_after.settings["unloadGraceSeconds"], json!(60));

        // Store 2 resets fleet key -> tombstone wins over older s1 entry when merged back
        s2.reset_fleet_settings_keys_with_bus("c2", &["unloadSettledWhenIdle"], None)
            .unwrap();
        let e2 = s2.list_fleet_setting_entries().unwrap();
        let (c1_changed, _) = s1.merge_fleet_settings_with_bus("c1", &e2, None).unwrap();
        assert!(c1_changed);
        let snap1_final = s1.snapshot("c1", vec![], json!({})).unwrap();
        assert_eq!(snap1_final.settings["unloadSettledWhenIdle"], json!(true));
        assert!(
            !snap1_final
                .fleet_settings
                .contains_key("unloadSettledWhenIdle")
        );

        // Older stale HLC from e1 does NOT resurrect deleted/reset key on s2
        let (stale_changed, _) = s2.merge_fleet_settings_with_bus("c2", &e1, None).unwrap();
        assert!(!stale_changed);

        // Excessive future HLC drift (>1h max_delta) is rejected so skewed peers cannot lock out local edits
        let future_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64
            + 7_200_000;
        let future_hlc = format!(
            "{}/000000000000000000000000000000ff",
            uhlc::NTP64::from(std::time::Duration::from_millis(future_ms))
        );
        let mut drifted = BTreeMap::new();
        drifted.insert(
            "unloadGraceSeconds".into(),
            crate::domain::settings::FleetSettingEntry {
                value: Some(json!(999)),
                hlc: future_hlc,
                tombstone: false,
            },
        );
        let (drift_changed, _) = s1
            .merge_fleet_settings_with_bus("c1", &drifted, None)
            .unwrap();
        assert!(!drift_changed);
        let mut local_patch = Map::new();
        local_patch.insert("unloadGraceSeconds".into(), json!(45));
        let after_local = s1
            .update_fleet_settings_patch_with_bus("c1", &local_patch, None)
            .unwrap();
        assert_eq!(after_local.payload["unloadGraceSeconds"], json!(45));
    }

    #[test]
    fn machine_overrides_never_outlive_their_difference_from_fleet() {
        let d1 = TempDir::new().unwrap();
        let d2 = TempDir::new().unwrap();
        let local = Store::open(&d1.path().join("local.db")).unwrap();
        let remote = Store::open(&d2.path().join("remote.db")).unwrap();
        let wc = |after: Value, on_merge: bool| {
            json!({
                "mode": "custom", "worktreeOnDelete": true, "worktreeOnClose": true,
                "worktreeOnMerge": on_merge, "worktreeSettledAfterDays": after,
                "worktreeUnchanged": false,
                "worktreeKeepWhen": "uncommitted-changes",
            })
        };
        let patch = |pairs: &[(&str, Value)]| -> Map<String, Value> {
            pairs
                .iter()
                .map(|(k, v)| (k.to_string(), v.clone()))
                .collect()
        };

        // A preset applied on each machine, then the same preset applied to Fleet Common.
        let preset = patch(&[
            ("unloadGraceSeconds", json!(3)),
            ("worktreeCleanup", wc(json!(14), true)),
        ]);
        local.update_settings_patch(&preset).unwrap();
        remote.update_settings_patch(&preset).unwrap();
        local
            .update_fleet_settings_patch_with_bus("c1", &preset, None)
            .unwrap();
        let (changed, _) = remote
            .merge_fleet_settings_with_bus("c2", &local.list_fleet_setting_entries().unwrap(), None)
            .unwrap();
        assert!(changed);
        assert!(
            local
                .snapshot("c1", vec![], json!({}))
                .unwrap()
                .settings_overrides
                .is_empty()
        );
        assert!(
            remote
                .snapshot("c2", vec![], json!({}))
                .unwrap()
                .settings_overrides
                .is_empty()
        );

        // The next Fleet edit reaches both machines instead of being hidden by equal overrides.
        let edit = patch(&[("unloadGraceSeconds", json!(30))]);
        local
            .update_fleet_settings_patch_with_bus("c1", &edit, None)
            .unwrap();
        remote
            .merge_fleet_settings_with_bus("c2", &local.list_fleet_setting_entries().unwrap(), None)
            .unwrap();
        assert_eq!(
            local.get_settings_map().unwrap()["unloadGraceSeconds"],
            json!(30)
        );
        assert_eq!(
            remote.get_settings_map().unwrap()["unloadGraceSeconds"],
            json!(30)
        );

        // A machine edit of one cleanup field keeps only that field; the rest follows Fleet.
        local
            .update_settings_patch(&patch(&[("worktreeCleanup", wc(json!(14), false))]))
            .unwrap();
        let ov = local.get_explicit_settings_map().unwrap();
        assert_eq!(ov["worktreeCleanup"], json!({ "worktreeOnMerge": false }));
        local
            .update_fleet_settings_patch_with_bus(
                "c1",
                &patch(&[("worktreeCleanup", wc(json!(30), true))]),
                None,
            )
            .unwrap();
        let eff = local.get_settings_map().unwrap();
        assert_eq!(
            eff["worktreeCleanup"]["worktreeSettledAfterDays"],
            json!(30)
        );
        assert_eq!(eff["worktreeCleanup"]["worktreeOnMerge"], json!(false));

        // Fleet catching up with the field drops it, and the machine follows Fleet again.
        local
            .update_fleet_settings_patch_with_bus(
                "c1",
                &patch(&[("worktreeCleanup", wc(json!(30), false))]),
                None,
            )
            .unwrap();
        assert!(
            !local
                .get_explicit_settings_map()
                .unwrap()
                .contains_key("worktreeCleanup")
        );

        // Rows already on disk that equal the inherited value are dropped at startup.
        let path = d2.path().join("remote.db");
        drop(remote);
        {
            let conn = Connection::open(&path).unwrap();
            conn.execute(
                "INSERT INTO machine_settings(key, value_json, updated_at) VALUES ('unloadGraceSeconds', '30', 0), ('gitAutoFetchMinutes', '15', 0), ('projectsBaseDir', '\"/data/p\"', 0)",
                [],
            )
            .unwrap();
        }
        let reopened = Store::open(&path).unwrap();
        let ov = reopened.get_explicit_settings_map().unwrap();
        assert!(
            !ov.contains_key("unloadGraceSeconds"),
            "equals Fleet Common"
        );
        assert!(
            !ov.contains_key("gitAutoFetchMinutes"),
            "equals the default"
        );
        assert_eq!(
            ov["projectsBaseDir"],
            json!("/data/p"),
            "a real difference stays"
        );
    }

    #[test]
    fn upgrade_preserves_existing_machine_settings_and_adds_fleet_table() {
        let dir = TempDir::new().unwrap();
        let db_path = dir.path().join("legacy_v2.db");
        {
            let store = Store::open(&db_path).unwrap();
            let mut m = Map::new();
            m.insert("unloadGraceSeconds".into(), json!(45));
            store.update_settings_patch(&m).unwrap();
        }
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch("DROP TABLE IF EXISTS fleet_settings;")
                .unwrap();
        }
        let store = Store::open(&db_path).unwrap();
        let snap = store.snapshot("c", vec![], json!({})).unwrap();
        assert_eq!(
            snap.settings_overrides.get("unloadGraceSeconds"),
            Some(&json!(45))
        );
        assert_eq!(snap.settings["unloadGraceSeconds"], json!(45));
        assert!(store.get_fleet_settings_map().unwrap().is_empty());
    }

    #[test]
    fn tombstone_doc_revision_is_added_to_existing_database() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("state.db");
        let store = Store::open(&path).unwrap();
        store.upsert_session(&mk_session("tb-old", "Old")).unwrap();
        store.delete_session("tb-old").unwrap();
        drop(store);
        Connection::open(&path)
            .unwrap()
            .execute_batch(
                "ALTER TABLE deleted_tabs DROP COLUMN doc_version;
                 ALTER TABLE deleted_tabs DROP COLUMN doc_core_id;",
            )
            .unwrap();

        let store = Store::open(&path).unwrap();
        let doc = |core_id: &'static str, version| DocRevision {
            core_id: Some(core_id),
            version,
        };
        // A deletion without a document version is not lifted by any document.
        assert!(
            !store
                .clear_reopened_tab_tombstone("tb-old", doc("b", 99))
                .unwrap()
        );
        for reopened_in in [doc("a", 8), doc("b", 1)] {
            store
                .upsert_session(&mk_session("tb-moved", "Moved"))
                .unwrap();
            store
                .delete_session_tx_and_log("tb-moved", false, Some(doc("a", 7)))
                .unwrap();
            assert!(
                !store
                    .clear_reopened_tab_tombstone("tb-moved", doc("a", 7))
                    .unwrap()
            );
            assert!(
                store
                    .clear_reopened_tab_tombstone("tb-moved", reopened_in)
                    .unwrap()
            );
        }
        assert_eq!(
            store.list_deleted_tabs().unwrap(),
            BTreeSet::from(["tb-old".to_string()])
        );
    }

    #[test]
    fn deleted_tabs_tombstone_lifecycle() {
        let dir = TempDir::new().unwrap();
        let store = Store::open(&dir.path().join("state.db")).unwrap();
        let now = now_ms();
        let mut row = mk_session("tb-del", "Delete Me").to_persisted_row();
        row.created_at = now;
        row.updated_at = now;
        row.last_activity_at = now;
        row.shelf_state = "settled".into();
        row.settled_at = Some(now);
        row.settled_reason = Some("manual".into());
        row.dormant = true;
        row.unloaded_at = Some(now);
        let agg = SessionAggregate::from_persisted_row(row);
        store.upsert_session(&agg).unwrap();
        assert!(store.list_deleted_tabs().unwrap().is_empty());

        assert!(store.delete_session("tb-del").unwrap().is_some());
        assert!(store.list_deleted_tabs().unwrap().contains("tb-del"));
        assert_eq!(
            store.snapshot("c", vec![], json!({})).unwrap().deleted_tabs,
            vec!["tb-del".to_string()]
        );

        // UpsertIfNotDeleted MUST fail with SessionDeleted while tombstone exists
        let err = store
            .transition_session("tb-del", MutationPolicy::UpsertIfNotDeleted, |_| {
                Ok((SessionAggregate::new_default("tb-del", now), true))
            })
            .unwrap_err();
        assert!(matches!(
            err,
            StoreMutationError::Domain(DomainError::SessionDeleted)
        ));

        // Grace window (30s) preserves fresh tombstones even if core no longer lists the tab
        let empty_present: HashSet<String> = HashSet::new();
        assert_eq!(
            store
                .prune_deleted_tabs_with_grace(&empty_present, 30_000)
                .unwrap(),
            0
        );
        assert!(store.list_deleted_tabs().unwrap().contains("tb-del"));

        let present: HashSet<String> = ["tb-del".to_string()].into_iter().collect();
        assert_eq!(store.prune_deleted_tabs(&present).unwrap(), 0);
        assert!(store.list_deleted_tabs().unwrap().contains("tb-del"));

        assert_eq!(store.prune_deleted_tabs(&empty_present).unwrap(), 1);
        assert!(store.list_deleted_tabs().unwrap().is_empty());
        assert!(
            store
                .snapshot("c", vec![], json!({}))
                .unwrap()
                .deleted_tabs
                .is_empty()
        );

        // Deleting again then explicitly re-creating with CreateForce clears the tombstone
        store.upsert_session(&agg).unwrap();
        store.delete_session("tb-del").unwrap();
        assert!(store.list_deleted_tabs().unwrap().contains("tb-del"));
        store
            .transition_session("tb-del", MutationPolicy::CreateForce, |_| {
                Ok((SessionAggregate::new_default("tb-del", now), true))
            })
            .unwrap();
        assert!(store.list_deleted_tabs().unwrap().is_empty());

        // Same tombstone lifecycle for deleted_projects
        let proj = ProjectRecord {
            key: "local::/tmp/del-proj".into(),
            folder: "/tmp/del-proj".into(),
            machine: None,
            name: "del-proj".into(),
            custom_name: false,
            color: Some("#112233".into()),
            custom_color: false,
            favicon_path: String::new(),
            favicon_checked_at: 0,
            icon: None,
            sort_order: 0,
            created_at: now,
            updated_at: now,
            archived_at: None,
        };
        store.upsert_project(&proj).unwrap();
        store.remove_project(&proj.key).unwrap();
        assert!(store.list_deleted_projects().unwrap().contains(&proj.key));
        assert_eq!(
            store
                .snapshot("c", vec![], json!({}))
                .unwrap()
                .deleted_projects,
            vec![proj.key.clone()]
        );
        let proj_err = store
            .transition_project(
                "c",
                &proj.key,
                MutationPolicy::UpsertIfNotDeleted,
                None,
                |_| Ok(None),
            )
            .unwrap_err();
        assert!(matches!(
            proj_err,
            StoreMutationError::Domain(DomainError::ProjectDeleted(_))
        ));
        store
            .transition_project("c", &proj.key, MutationPolicy::CreateForce, None, |_| {
                Ok(Some((proj.clone(), true)))
            })
            .unwrap();
        assert!(!store.list_deleted_projects().unwrap().contains(&proj.key));
    }

    #[test]
    fn legacy_v0_migration_normalizes_dirty_rows_and_preserves_snapshots() {
        let dir = TempDir::new().unwrap();
        let db_path = dir.path().join("legacy_v0.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "PRAGMA foreign_keys = ON;
                 CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 CREATE TABLE projects (
                    key TEXT PRIMARY KEY, folder TEXT NOT NULL, name TEXT NOT NULL,
                    custom_name INTEGER NOT NULL DEFAULT 0, color TEXT,
                    custom_color INTEGER NOT NULL DEFAULT 0, favicon_path TEXT NOT NULL DEFAULT '',
                    favicon_checked_at INTEGER NOT NULL DEFAULT 0, sort_order INTEGER NOT NULL DEFAULT 0,
                    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER
                 );
                 CREATE TABLE threads (
                    tab_id TEXT PRIMARY KEY, space_id TEXT NOT NULL DEFAULT '',
                    title TEXT NOT NULL, title_source TEXT NOT NULL DEFAULT 'auto',
                    last_seen_tab_name TEXT NOT NULL DEFAULT '', jsonl_title TEXT NOT NULL DEFAULT '',
                    jsonl_title_checked_at INTEGER NOT NULL DEFAULT 0,
                    session_discovery_checked_at INTEGER NOT NULL DEFAULT 0,
                    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_activity_at INTEGER NOT NULL,
                    last_status TEXT NOT NULL DEFAULT 'idle', working_since INTEGER, working_left_at INTEGER,
                    settled INTEGER NOT NULL DEFAULT 0, settled_at INTEGER, settled_reason TEXT,
                    settled_while_working INTEGER NOT NULL DEFAULT 0, snoozed_until INTEGER, snoozed_at INTEGER,
                    woke_from_snooze INTEGER NOT NULL DEFAULT 0, pinned_at INTEGER, archived_at INTEGER,
                    seen_turn INTEGER NOT NULL DEFAULT 0, last_turn INTEGER NOT NULL DEFAULT 0,
                    unread INTEGER NOT NULL DEFAULT 0, unloaded INTEGER NOT NULL DEFAULT 0,
                    unloaded_at INTEGER, dormant_pane_synced INTEGER NOT NULL DEFAULT 1,
                    pending_close_panes_json TEXT NOT NULL DEFAULT '[]'
                 );
                 CREATE TABLE thread_snapshots (
                    tab_id TEXT PRIMARY KEY REFERENCES threads(tab_id) ON DELETE CASCADE,
                    agent TEXT NOT NULL, session_id TEXT NOT NULL DEFAULT '',
                    session_file TEXT NOT NULL DEFAULT '', session_file_exists INTEGER NOT NULL DEFAULT 0,
                    cwd TEXT NOT NULL DEFAULT '', branch TEXT, is_scratch INTEGER NOT NULL DEFAULT 0,
                    title TEXT NOT NULL DEFAULT '', preview_lines_json TEXT NOT NULL DEFAULT '[]',
                    captured_at INTEGER NOT NULL
                 );
                 CREATE TABLE machine_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
                 CREATE TABLE git_cache (
                    cwd TEXT PRIMARY KEY, checked_at INTEGER NOT NULL, is_git INTEGER NOT NULL DEFAULT 0,
                    root TEXT NOT NULL DEFAULT '', common_dir TEXT, branch TEXT,
                    is_worktree INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0,
                    ahead_count INTEGER NOT NULL DEFAULT 0
                 );
                 CREATE TABLE pr_cache (
                    root TEXT NOT NULL, branch TEXT NOT NULL, checked_at INTEGER NOT NULL,
                    none INTEGER NOT NULL DEFAULT 1, number INTEGER, title TEXT, url TEXT, state TEXT,
                    is_draft INTEGER, head_ref_name TEXT, base_ref_name TEXT, additions INTEGER, deletions INTEGER,
                    PRIMARY KEY (root, branch)
                 );
                 CREATE TABLE event_log (
                    seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL,
                    entity_id TEXT NOT NULL, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL
                 );
                 CREATE TABLE deleted_tabs (tab_id TEXT PRIMARY KEY, deleted_at INTEGER NOT NULL);
                 -- Dirty row: archived_at + settled + pinned_at + snoozed_until + woke_from_snooze all simultaneously set!
                 INSERT INTO threads(
                    tab_id, space_id, title, created_at, updated_at, last_activity_at,
                    settled, settled_at, snoozed_until, woke_from_snooze, pinned_at, archived_at, unread
                 ) VALUES (
                    'tb-dirty', 'sp1', 'Dirty legacy', 100, 200, 200,
                    1, 150, 999999, 1, 120, 180, 1
                 );
                 INSERT INTO thread_snapshots(
                    tab_id, agent, session_id, cwd, title, preview_lines_json, captured_at
                 ) VALUES (
                    'tb-dirty', 'claude', 'sid-legacy', '/repo/dirty', 'Dirty legacy', '[\"hi\"]', 190
                 );",
            )
            .unwrap();
        }

        // Open with v3 Store: must migrate cleanly, write `.v2.bak`, and NOT CASCADE wipe snapshots!
        let store = Store::open(&db_path).unwrap();
        assert!(dir.path().join("legacy_v0.db.v2.bak").is_file());
        let (migrated, _) = store.get_session("tb-dirty").unwrap().unwrap();
        assert_eq!(migrated.shelf_wire(), "archived");
        assert!(migrated.wake().is_none());
        assert!(!migrated.is_unread());
        assert_eq!(migrated.archived_at(), Some(180));
        let snap = migrated
            .snapshot()
            .expect("session_snapshots must NOT be CASCADE wiped during migration");
        assert_eq!(snap.transcript_id, "sid-legacy");
        assert_eq!(snap.preview_lines, vec!["hi".to_string()]);
    }

    #[test]
    fn v1_to_v2_migration_reclaims_pending_tids_normalizes_settings_and_persists_layout() {
        let dir = TempDir::new().unwrap();
        let db_path = dir.path().join("legacy_v1.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "PRAGMA foreign_keys = ON;
                 PRAGMA user_version = 1;
                 CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 INSERT INTO meta(key, value) VALUES ('schema_version', '1');
                 CREATE TABLE projects (
                    key TEXT PRIMARY KEY, folder TEXT NOT NULL, name TEXT NOT NULL,
                    custom_name INTEGER NOT NULL DEFAULT 0, color TEXT,
                    custom_color INTEGER NOT NULL DEFAULT 0, favicon_path TEXT NOT NULL DEFAULT '',
                    favicon_checked_at INTEGER NOT NULL DEFAULT 0, sort_order INTEGER NOT NULL DEFAULT 0,
                    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER
                 );
                 CREATE TABLE threads (
                    tab_id TEXT PRIMARY KEY, space_id TEXT NOT NULL DEFAULT '',
                    title TEXT NOT NULL, title_source TEXT NOT NULL DEFAULT 'auto',
                    last_seen_tab_name TEXT NOT NULL DEFAULT '', jsonl_title TEXT NOT NULL DEFAULT '',
                    jsonl_title_checked_at INTEGER NOT NULL DEFAULT 0,
                    session_discovery_checked_at INTEGER NOT NULL DEFAULT 0,
                    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_activity_at INTEGER NOT NULL,
                    last_status TEXT NOT NULL DEFAULT 'idle', working_since INTEGER, working_left_at INTEGER,
                    settled INTEGER NOT NULL DEFAULT 0, settled_at INTEGER, settled_reason TEXT,
                    settled_while_working INTEGER NOT NULL DEFAULT 0, snoozed_until INTEGER, snoozed_at INTEGER,
                    woke_from_snooze INTEGER NOT NULL DEFAULT 0, pinned_at INTEGER, archived_at INTEGER,
                    seen_turn INTEGER NOT NULL DEFAULT 0, last_turn INTEGER NOT NULL DEFAULT 0,
                    unread INTEGER NOT NULL DEFAULT 0, unloaded INTEGER NOT NULL DEFAULT 0,
                    unloaded_at INTEGER, dormant_pane_synced INTEGER NOT NULL DEFAULT 1,
                    pending_close_panes_json TEXT NOT NULL DEFAULT '[]',
                    shelf_state TEXT NOT NULL DEFAULT 'active', settled_active_anchor TEXT,
                    status_kind TEXT, status_msg TEXT, status_progress INTEGER,
                    last_known_agent TEXT, revision INTEGER NOT NULL DEFAULT 0
                 );
                 CREATE TABLE thread_snapshots (
                    tab_id TEXT PRIMARY KEY REFERENCES threads(tab_id) ON DELETE CASCADE,
                    agent TEXT NOT NULL, session_id TEXT NOT NULL DEFAULT '',
                    session_file TEXT NOT NULL DEFAULT '', session_file_exists INTEGER NOT NULL DEFAULT 0,
                    cwd TEXT NOT NULL DEFAULT '', branch TEXT, is_scratch INTEGER NOT NULL DEFAULT 0,
                    title TEXT NOT NULL DEFAULT '', preview_lines_json TEXT NOT NULL DEFAULT '[]',
                    captured_at INTEGER NOT NULL, secondary_panes_json TEXT NOT NULL DEFAULT '[]'
                 );
                 CREATE TABLE machine_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
                 CREATE TABLE git_cache (
                    cwd TEXT PRIMARY KEY, checked_at INTEGER NOT NULL, is_git INTEGER NOT NULL DEFAULT 0,
                    root TEXT NOT NULL DEFAULT '', common_dir TEXT, branch TEXT,
                    is_worktree INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0,
                    ahead_count INTEGER NOT NULL DEFAULT 0, ahead_known INTEGER NOT NULL DEFAULT 0
                 );
                 CREATE TABLE pr_cache (
                    root TEXT NOT NULL, branch TEXT NOT NULL, checked_at INTEGER NOT NULL,
                    none INTEGER NOT NULL DEFAULT 1, number INTEGER, title TEXT, url TEXT, state TEXT,
                    is_draft INTEGER, head_ref_name TEXT, base_ref_name TEXT, additions INTEGER, deletions INTEGER,
                    PRIMARY KEY (root, branch)
                 );
                 CREATE TABLE event_log (
                    seq INTEGER PRIMARY KEY, kind TEXT NOT NULL,
                    entity_id TEXT NOT NULL, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL
                 );
                 CREATE TABLE deleted_tabs (tab_id TEXT PRIMARY KEY, deleted_at INTEGER NOT NULL);
                 CREATE TABLE deleted_projects (key TEXT PRIMARY KEY, deleted_at INTEGER NOT NULL);

                 INSERT INTO threads(
                    tab_id, space_id, title, created_at, updated_at, last_activity_at,
                    settled, settled_at, unloaded, unloaded_at, dormant_pane_synced,
                    pending_close_panes_json, shelf_state
                 ) VALUES (
                    'tb-unloading', 'sp1', 'Unloading legacy', 100, 200, 200,
                    1, 150, 1, 190, 0,
                    '[{\"pane\":\"p1\",\"terminal\":\"t-old-1\"},{\"pane\":\"p2\",\"terminal\":\"t-old-2\"}]',
                    'settled'
                 );
                 INSERT INTO thread_snapshots(
                    tab_id, agent, session_id, cwd, title, preview_lines_json, captured_at
                 ) VALUES (
                    'tb-unloading', 'claude', 'sid-v1', '/repo/v1', 'Unloading legacy', '[\"line\"]', 190
                 );
                 INSERT INTO machine_settings(key, value_json, updated_at) VALUES
                    ('worktreeCleanup', '{\"mode\":\"bogus\",\"worktreeKeepWhen\":\"typo\",\"worktreeOnDelete\":true}', 100),
                    ('unknownLegacyKey', '\"drop_me\"', 100),
                    ('prPollSeconds', '1', 100);",
            )
            .unwrap();
        }

        let store = Store::open(&db_path).unwrap();
        assert_eq!(
            store.get_meta("schema_version").unwrap().as_deref(),
            Some("3")
        );
        assert_eq!(
            store.take_startup_reclaim_terminals(),
            vec!["t-old-1".to_string(), "t-old-2".to_string()]
        );
        assert!(store.take_startup_reclaim_terminals().is_empty());

        let (t, _) = store.get_session("tb-unloading").unwrap().unwrap();
        assert!(t.is_dormant());
        assert_eq!(t.snapshot().unwrap().transcript_id, "sid-v1");

        let explicit = store.get_explicit_settings_map().unwrap();
        assert!(!explicit.contains_key("unknownLegacyKey"));
        assert_eq!(explicit["prPollSeconds"], json!(5));
        assert_eq!(explicit["worktreeCleanup"]["mode"], json!("off"));
        assert_eq!(
            store.get_settings_map().unwrap()["worktreeCleanup"]["worktreeKeepWhen"],
            json!("uncommitted-changes")
        );

        // Verify pane_layout + live claim roundtrip persistence.
        let layout = PaneLayoutNode::Split {
            split_type: "vertical".into(),
            size: Some(json!(50)),
            children: vec![
                PaneLayoutNode::Leaf {
                    slot_index: 0,
                    size: None,
                },
                PaneLayoutNode::Leaf {
                    slot_index: 1,
                    size: None,
                },
            ],
        };
        let mut live_row = mk_session("tb-layout", "Multi-pane").to_persisted_row();
        live_row.live_agent = Some("codex".into());
        live_row.transcript_id = Some("sid-live".into());
        live_row.transcript_file = Some("/tmp/live.jsonl".into());
        live_row.agent_started_at_ms = Some(123_456);
        live_row.turn_starts = 3;
        live_row.snapshot = Some(SessionSnapshot {
            tab_id: "tb-layout".into(),
            agent: "codex".into(),
            cwd: "/repo/mp".into(),
            pane_layout: Some(layout.clone()),
            ..Default::default()
        });
        store
            .upsert_session(&SessionAggregate::from_persisted_row(live_row))
            .unwrap();
        let (reloaded, _) = store.get_session("tb-layout").unwrap().unwrap();
        assert_eq!(reloaded.live_agent(), Some("codex"));
        assert_eq!(reloaded.transcript_id(), Some("sid-live"));
        assert_eq!(reloaded.transcript_file(), Some("/tmp/live.jsonl"));
        assert_eq!(reloaded.agent_started_at_ms(), Some(123_456));
        assert_eq!(reloaded.turn_starts(), 3);
        assert_eq!(reloaded.snapshot().unwrap().pane_layout, Some(layout));
    }

    fn merged_lookup() -> PrLookup {
        PrLookup {
            number: 7,
            state: "MERGED".into(),
            url: "https://github.com/o/r/pull/7".into(),
            title: "Ship it".into(),
            is_draft: false,
            additions: 12,
            deletions: 3,
        }
    }

    #[test]
    fn tracked_prs_ride_on_every_session_read_and_event() {
        let store = Store::open_in_memory().unwrap();
        store.upsert_session(&mk_session("tb-1", "t")).unwrap();
        let (_, empty_prs) = store.get_session("tb-1").unwrap().unwrap();
        assert!(empty_prs.is_empty());
        assert!(
            store
                .record_pending_push("tb-1", "github.com/o/r", "feat", "s1", 10)
                .unwrap()
                .is_some()
        );
        let row = store.list_pending_prs().unwrap().remove(0);

        let head = store.head_seq().unwrap();
        let refresh = store
            .update_pending_pr_lookup(&row, &merged_lookup(), 20)
            .unwrap()
            .unwrap();
        assert_eq!(refresh.1[0].title, "Ship it");
        let CachedSyncOutcome::Delta { events: logged, .. } =
            store.sync_since_cached(head).unwrap()
        else {
            panic!("a delta from the event log");
        };
        assert_eq!(logged.len(), 1);
        assert_eq!(logged[0].kind, "upsert_session");
        assert_eq!(logged[0].payload["trackedPrs"][0]["number"], 7);
        assert_eq!(logged[0].payload["trackedPrs"][0]["additions"], 12);

        // Ordinary session mutations keep the list, so a client never sees it flicker away.
        let (_, prs_after, ev) = store
            .transition_session("tb-1", MutationPolicy::ExistingOnly, |s| {
                let mut s = s.unwrap();
                let outcome = crate::domain::session::apply_event(
                    &s,
                    crate::domain::session::SessionEvent::Rename {
                        title: Some("renamed".into()),
                        synced_tab_name: None,
                    },
                    &crate::domain::session::TransitionCtx {
                        now_ms: 25,
                        working_hysteresis_ms:
                            crate::domain::session::DEFAULT_WORKING_HYSTERESIS_MS,
                        snooze_wake_policy: crate::domain::session::SnoozeWakePolicy::default(),
                        auto_await_children: false,
                    },
                )?;
                s = outcome.next;
                Ok((s, true))
            })
            .unwrap();
        assert_eq!(prs_after.len(), 1);
        assert_eq!(ev.unwrap().payload["trackedPrs"][0]["state"], "MERGED");
        let listed = store.cached_tables_for_snapshot().unwrap().tracked_prs["tb-1"].clone();
        assert_eq!(listed[0].number, Some(7));

        // Consuming keeps the finished PR listed, stamped; only pushes that never got a PR are dropped.
        assert!(
            store
                .record_pending_push("tb-1", "github.com/o/r", "other", "s2", 15)
                .unwrap()
                .is_some()
        );
        assert_eq!(
            store.consume_finished_pending_prs("tb-1", 100).unwrap().0,
            2
        );
        let (_, kept) = store.get_session("tb-1").unwrap().unwrap();
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].branch, "feat");
        assert_eq!(
            kept[0].caused_settle_at, None,
            "consumed without settling the session"
        );
        let consumed = store.list_pending_prs().unwrap().remove(0);
        assert!(consumed.prs[0].is_consumed());

        // A PR reopened without a push is unfinished work again.
        let reopened = PrLookup {
            state: "OPEN".into(),
            ..merged_lookup()
        };
        assert!(
            store
                .update_pending_pr_lookup(&consumed, &reopened, 40)
                .unwrap()
                .is_some()
        );
        assert!(!store.list_pending_prs().unwrap()[0].prs[0].is_consumed());

        let closed = PrLookup {
            state: "CLOSED".into(),
            ..merged_lookup()
        };
        let row = store.list_pending_prs().unwrap().remove(0);
        assert!(
            store
                .update_pending_pr_lookup(&row, &closed, 50)
                .unwrap()
                .is_some()
        );
        assert!(
            store
                .record_pending_push("tb-1", "github.com/o/r", "feat", "s3", 60)
                .unwrap()
                .is_some()
        );
        // Pushing the branch again waits for the new commit's PR; the finished PR stays tracked.
        let fresh = store.list_pending_prs().unwrap().remove(0);
        assert_eq!(fresh.waiting_sha, "s3");
        assert_eq!((fresh.prs.len(), fresh.prs[0].number), (1, 7));
        let (_, listed) = store.get_session("tb-1").unwrap().unwrap();
        assert_eq!(
            listed.iter().map(|p| p.number).collect::<Vec<_>>(),
            [None, Some(7)]
        );
    }

    #[test]
    fn the_settle_and_the_prs_that_caused_it_commit_together() {
        let store = Store::open_in_memory().unwrap();
        store.upsert_session(&mk_session("tb-1", "t")).unwrap();
        let finish = |branch: &str, number: i64, state: &str| {
            assert!(
                store
                    .record_pending_push("tb-1", "github.com/o/r", branch, "s", 10)
                    .unwrap()
                    .is_some()
            );
            let row = store
                .list_pending_prs()
                .unwrap()
                .into_iter()
                .find(|r| r.branch == branch)
                .unwrap();
            let lookup = PrLookup {
                number,
                state: state.into(),
                ..merged_lookup()
            };
            assert!(
                store
                    .update_pending_pr_lookup(&row, &lookup, 20)
                    .unwrap()
                    .is_some()
            );
        };
        let cause_of = |n: i64| {
            store
                .get_session("tb-1")
                .unwrap()
                .unwrap()
                .1
                .into_iter()
                .find(|p| p.number == Some(n))
                .unwrap()
                .caused_settle_at
        };

        // #1 settles the session: the settle's own event already names it as the cause.
        finish("a", 1, "MERGED");
        let (_, _, ev) = store
            .settle_session_from_prs("tb-1", 0, |s| {
                let mut row = s.unwrap().to_persisted_row();
                row.shelf_state = "settled".into();
                row.settled_at = Some(25);
                row.settled_reason = Some("pr_merged".into());
                Ok((SessionAggregate::from_persisted_row(row), true))
            })
            .unwrap();
        assert!(ev.unwrap().0.payload["trackedPrs"][0]["causedSettleAt"].is_i64());
        assert!(cause_of(1).is_some());

        // #2 finishes while the session is already settled: consumed, but never named as the cause.
        finish("b", 2, "CLOSED");
        store.consume_finished_pending_prs("tb-1", 0).unwrap();
        assert_eq!(cause_of(2), None);

        // Reopening #1 makes it open work again, yet the session still names it as what settled it.
        let row = store
            .list_pending_prs()
            .unwrap()
            .into_iter()
            .find(|r| r.branch == "a")
            .unwrap();
        let reopened = PrLookup {
            number: 1,
            state: "OPEN".into(),
            ..merged_lookup()
        };
        assert!(
            store
                .update_pending_pr_lookup(&row, &reopened, 30)
                .unwrap()
                .is_some()
        );
        assert!(cause_of(1).is_some());
    }

    /// The table v0.22 used, and the trigger later builds added to it.
    const V0_22_TABLE: &str = "CREATE TABLE IF NOT EXISTS thread_pending_prs (
            tab_id TEXT NOT NULL REFERENCES sessions(tab_id) ON DELETE CASCADE,
            repo TEXT NOT NULL, branch TEXT NOT NULL, shas_json TEXT NOT NULL DEFAULT '[]',
            first_pushed_at INTEGER NOT NULL, last_pushed_at INTEGER NOT NULL,
            pr_number INTEGER, pr_state TEXT, pr_url TEXT, checked_at INTEGER NOT NULL DEFAULT 0,
            pr_title TEXT NOT NULL DEFAULT '', pr_is_draft INTEGER NOT NULL DEFAULT 0,
            pr_additions INTEGER NOT NULL DEFAULT 0, pr_deletions INTEGER NOT NULL DEFAULT 0,
            consumed_at INTEGER NOT NULL DEFAULT 0, caused_settle_at INTEGER NOT NULL DEFAULT 0,
            confirmed_at INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (tab_id, repo, branch));";
    const RESTART_TRIGGER: &str = "CREATE TRIGGER thread_pending_prs_restarted
            AFTER UPDATE OF first_pushed_at ON thread_pending_prs
            WHEN NEW.first_pushed_at <> OLD.first_pushed_at
                AND NEW.confirmed_at NOT IN (0, NEW.first_pushed_at)
         BEGIN
            UPDATE thread_pending_prs SET confirmed_at = 0
             WHERE tab_id = NEW.tab_id AND repo = NEW.repo AND branch = NEW.branch;
         END;";

    #[test]
    fn push_recorded_by_v0_21_does_not_inherit_an_older_confirmation() {
        // How v0.21.0 records a push onto a finished PR: it does not know `confirmed_at`.
        const V0_21_PUSH: &str = "INSERT INTO thread_pending_prs
                (tab_id, repo, branch, shas_json, first_pushed_at, last_pushed_at)
             VALUES ('tb-1', 'github.com/o/r', 'feat', '[\"s2\"]', 20000000, 20000000)
             ON CONFLICT(tab_id, repo, branch) DO UPDATE SET
                shas_json = excluded.shas_json, first_pushed_at = excluded.first_pushed_at,
                last_pushed_at = excluded.last_pushed_at, pr_number = NULL, pr_state = NULL;";
        let confirmed = |store: &Store, branch: &str| {
            let rows = store.list_pending_prs().unwrap();
            rows.iter()
                .find(|r| r.branch == branch)
                .unwrap()
                .confirmed_at
        };
        // A database only v0.22.0 used has no trigger yet when v0.21.0 writes to it.
        for has_trigger in [true, false] {
            let dir = TempDir::new().unwrap();
            let db = dir.path().join("state.db");
            {
                let store = Store::open(&db).unwrap();
                store.upsert_session(&mk_session("tb-1", "t")).unwrap();
            }
            {
                let conn = Connection::open(&db).unwrap();
                conn.execute_batch(V0_22_TABLE).unwrap();
                if has_trigger {
                    conn.execute_batch(RESTART_TRIGGER).unwrap();
                }
                // `again`: a new push v0.22 saw succeed started over with its own confirmation. `late`: the
                // confirmation of an earlier push was read after a later claim.
                conn.execute_batch(
                    "INSERT INTO thread_pending_prs (tab_id, repo, branch, shas_json, first_pushed_at,
                        last_pushed_at, pr_number, pr_state, confirmed_at) VALUES
                     ('tb-1', 'github.com/o/r', 'feat', '[\"s1\"]', 10000000, 10000000, 7, 'MERGED', 10000000),
                     ('tb-1', 'github.com/o/r', 'again', '[\"s2\"]', 20000000, 20000000, NULL, NULL, 20000000),
                     ('tb-1', 'github.com/o/r', 'late', '[\"s2\",\"s1\"]', 20000000, 20000000, NULL, NULL, 19700000);",
                )
                .unwrap();
                conn.execute_batch(V0_21_PUSH).unwrap();
                let stale: i64 = conn
                    .query_row(
                        "SELECT confirmed_at FROM thread_pending_prs WHERE branch = 'feat'",
                        [],
                        |r| r.get(0),
                    )
                    .unwrap();
                assert_eq!(stale, if has_trigger { 0 } else { 10_000_000 });
            }
            let store = Store::open(&db).unwrap();
            assert_eq!(confirmed(&store, "feat"), 0, "trigger: {has_trigger}");
            assert_eq!(confirmed(&store, "again"), 20_000_000);
            assert_eq!(confirmed(&store, "late"), 19_700_000);
            // The next push that succeeds confirms the row again.
            let saved =
                store.record_pending_push("tb-1", "github.com/o/r", "feat", "s3", 30_000_000);
            assert!(saved.unwrap().is_some());
            assert_eq!(confirmed(&store, "feat"), 30_000_000);
        }
    }

    #[test]
    fn pending_pr_table_from_v0_1_16_gains_detail_columns() {
        let dir = TempDir::new().unwrap();
        let db = dir.path().join("state.db");
        {
            let conn = Connection::open(&db).unwrap();
            conn.execute_batch(
                "PRAGMA user_version = 2;
                 CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 INSERT INTO meta(key, value) VALUES ('schema_version', '2');
                 CREATE TABLE projects (key TEXT PRIMARY KEY, folder TEXT NOT NULL, name TEXT NOT NULL, custom_name INTEGER NOT NULL DEFAULT 0, color TEXT, custom_color INTEGER NOT NULL DEFAULT 0, favicon_path TEXT NOT NULL DEFAULT '', favicon_checked_at INTEGER NOT NULL DEFAULT 0, sort_order INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER);
                 CREATE TABLE threads (tab_id TEXT PRIMARY KEY, space_id TEXT NOT NULL DEFAULT '', title TEXT NOT NULL, title_source TEXT NOT NULL DEFAULT 'auto', last_seen_tab_name TEXT NOT NULL DEFAULT '', jsonl_title TEXT NOT NULL DEFAULT '', jsonl_title_checked_at INTEGER NOT NULL DEFAULT 0, session_discovery_checked_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_activity_at INTEGER NOT NULL, last_status TEXT NOT NULL DEFAULT 'idle', working_since INTEGER, working_left_at INTEGER, settled INTEGER NOT NULL DEFAULT 0, settled_at INTEGER, settled_reason TEXT, settled_while_working INTEGER NOT NULL DEFAULT 0, snoozed_until INTEGER, snoozed_at INTEGER, woke_from_snooze INTEGER NOT NULL DEFAULT 0, pinned_at INTEGER, archived_at INTEGER, seen_turn INTEGER NOT NULL DEFAULT 0, last_turn INTEGER NOT NULL DEFAULT 0, unread INTEGER NOT NULL DEFAULT 0, unloaded INTEGER NOT NULL DEFAULT 0, unloaded_at INTEGER, dormant_pane_synced INTEGER NOT NULL DEFAULT 1, pending_close_panes_json TEXT NOT NULL DEFAULT '[]', shelf_state TEXT NOT NULL DEFAULT 'active', settled_active_anchor TEXT, status_kind TEXT, status_msg TEXT, status_progress INTEGER, last_known_agent TEXT, revision INTEGER NOT NULL DEFAULT 0, live_agent TEXT, live_session_id TEXT, live_session_file TEXT, agent_started_at_ms INTEGER, turn_starts INTEGER NOT NULL DEFAULT 0);
                 CREATE TABLE thread_snapshots (tab_id TEXT PRIMARY KEY REFERENCES threads(tab_id) ON DELETE CASCADE, agent TEXT NOT NULL, session_id TEXT NOT NULL DEFAULT '', session_file TEXT NOT NULL DEFAULT '', session_file_exists INTEGER NOT NULL DEFAULT 0, cwd TEXT NOT NULL DEFAULT '', branch TEXT, is_scratch INTEGER NOT NULL DEFAULT 0, title TEXT NOT NULL DEFAULT '', preview_lines_json TEXT NOT NULL DEFAULT '[]', captured_at INTEGER NOT NULL, secondary_panes_json TEXT NOT NULL DEFAULT '[]', pane_layout_json TEXT);
                 CREATE TABLE machine_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
                 CREATE TABLE git_cache (cwd TEXT PRIMARY KEY, checked_at INTEGER NOT NULL, is_git INTEGER NOT NULL DEFAULT 0, root TEXT NOT NULL DEFAULT '', common_dir TEXT, branch TEXT, is_worktree INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0, ahead_count INTEGER NOT NULL DEFAULT 0, ahead_known INTEGER NOT NULL DEFAULT 0);
                 CREATE TABLE pr_cache (root TEXT NOT NULL, branch TEXT NOT NULL, checked_at INTEGER NOT NULL, none INTEGER NOT NULL DEFAULT 1, number INTEGER, title TEXT, url TEXT, state TEXT, is_draft INTEGER, head_ref_name TEXT, base_ref_name TEXT, additions INTEGER, deletions INTEGER, PRIMARY KEY (root, branch));
                 CREATE TABLE event_log (seq INTEGER PRIMARY KEY, kind TEXT NOT NULL, entity_id TEXT NOT NULL, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL);
                 CREATE TABLE deleted_tabs (tab_id TEXT PRIMARY KEY, deleted_at INTEGER NOT NULL);
                 INSERT INTO threads(tab_id, space_id, title, created_at, updated_at, last_activity_at) VALUES ('tb-1', 'sp1', 't', 1, 1, 1);
                 CREATE TABLE thread_pending_prs (
                    tab_id TEXT NOT NULL REFERENCES threads(tab_id) ON DELETE CASCADE,
                    repo TEXT NOT NULL, branch TEXT NOT NULL, shas_json TEXT NOT NULL DEFAULT '[]',
                    first_pushed_at INTEGER NOT NULL, last_pushed_at INTEGER NOT NULL,
                    pr_number INTEGER, pr_state TEXT, pr_url TEXT, checked_at INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY (tab_id, repo, branch));
                 INSERT INTO thread_pending_prs VALUES ('tb-1', 'github.com/o/r', 'feat', '[\"s\"]', 1, 1, 5, 'OPEN', 'u', 2);",
            )
            .unwrap();
        }
        let store = Store::open(&db).unwrap();
        let row = store.list_pending_prs().unwrap().remove(0);
        let pr = &row.prs[0];
        assert_eq!((pr.number, pr.title.as_str(), pr.consumed_at), (5, "", 0));
        assert_eq!(
            store.get_session("tb-1").unwrap().unwrap().1[0].number,
            Some(5)
        );
    }

    #[test]
    fn rows_an_older_daemon_wrote_after_the_migration_are_added_without_losing_newer_ones() {
        let dir = TempDir::new().unwrap();
        let db = dir.path().join("state.db");
        let push = |store: &Store, branch: &str, sha: &str, at: i64| {
            let saved = store.record_pending_push("tb-1", "github.com/o/r", branch, sha, at);
            assert!(saved.unwrap().is_some());
        };
        {
            let store = Store::open(&db).unwrap();
            store.upsert_session(&mk_session("tb-1", "t")).unwrap();
            for (branch, number) in [("feat", 7), ("kept", 8)] {
                push(&store, branch, "s1", 10_000_000);
                let rows = store.list_pending_prs().unwrap();
                let row = rows.iter().find(|r| r.branch == branch).unwrap();
                let found = PrLookup {
                    number,
                    ..merged_lookup()
                };
                let saved = store.update_pending_pr_lookup(row, &found, 10_000_001);
                assert!(saved.unwrap().is_some());
            }
            store.consume_finished_pending_prs("tb-1", 0).unwrap();
            for branch in ["feat", "kept"] {
                push(&store, branch, "s2", 20_000_000);
            }
        }
        {
            // The downgraded daemon starts with an empty table. It sees a new push of `feat` reach #9, and for
            // `kept` it has only older data.
            let conn = Connection::open(&db).unwrap();
            conn.execute_batch(V0_22_TABLE).unwrap();
            conn.execute_batch(RESTART_TRIGGER).unwrap();
            conn.execute_batch(
                "INSERT INTO thread_pending_prs (tab_id, repo, branch, shas_json, first_pushed_at, last_pushed_at,
                    pr_number, pr_state, checked_at) VALUES
                 ('tb-1', 'github.com/o/r', 'feat', '[\"s3\"]', 30000000, 30000000, 9, 'OPEN', 30000001),
                 ('tb-1', 'github.com/o/r', 'kept', '[\"s1\"]', 10000000, 10000000, 8, 'OPEN', 10000000);",
            )
            .unwrap();
        }
        let store = Store::open(&db).unwrap();
        let rows = store.list_pending_prs().unwrap();
        let (feat, kept) = (&rows[0], &rows[1]);
        assert_eq!(feat.shas, ["s1", "s2", "s3"]);
        assert_eq!((feat.waiting_sha.as_str(), feat.confirmed_at), ("s3", 0));
        assert_eq!(
            (feat.first_pushed_at, feat.last_pushed_at),
            (10_000_000, 30_000_000)
        );
        assert_eq!((feat.prs[0].number, feat.prs[1].number), (7, 9));
        assert!(feat.prs[0].is_consumed() && !feat.prs[1].is_terminal());
        assert_eq!(
            (kept.waiting_sha.as_str(), kept.confirmed_at),
            ("s2", 20_000_000)
        );
        assert_eq!(kept.last_pushed_at, 20_000_000);
        assert_eq!(kept.prs.len(), 1);
        assert!(kept.prs[0].is_terminal() && kept.prs[0].is_consumed());
    }

    #[test]
    fn a_handed_off_branch_tells_older_versions_about_the_pr_that_blocks_settling() {
        let pr = |number: i64, state: &str, consumed_at: i64| ThreadPr {
            number,
            state: state.into(),
            consumed_at,
            ..Default::default()
        };
        let known = |waiting_sha: &str, prs: Vec<ThreadPr>| {
            let row = PendingPrRow {
                waiting_sha: waiting_sha.into(),
                prs,
                ..Default::default()
            };
            let sent = serde_json::to_value(&row).unwrap();
            assert_eq!(
                serde_json::from_value::<PendingPrRow>(sent.clone()).unwrap(),
                row
            );
            (sent["pr_number"].as_i64(), sent["consumed_at"].as_i64())
        };
        let merged = pr(3, "MERGED", 0);
        assert_eq!(
            known("s", vec![pr(1, "OPEN", 0), merged.clone()]),
            (Some(1), Some(0))
        );
        assert_eq!(known("s", vec![merged.clone()]), (None, Some(0)));
        assert_eq!(
            known("", vec![merged, pr(4, "MERGED", 9)]),
            (Some(3), Some(0))
        );
        assert_eq!(known("", vec![pr(4, "MERGED", 9)]), (Some(4), Some(9)));
    }

    #[test]
    fn one_pr_per_branch_table_migrates_bound_unbound_and_consumed_rows() {
        let dir = TempDir::new().unwrap();
        let db = dir.path().join("state.db");
        {
            let store = Store::open(&db).unwrap();
            store.upsert_session(&mk_session("tb-1", "t")).unwrap();
        }
        {
            let conn = Connection::open(&db).unwrap();
            conn.execute_batch(V0_22_TABLE).unwrap();
            conn.execute_batch(
                "PRAGMA foreign_keys = OFF;
                 DROP TABLE thread_prs;
                 DROP TABLE thread_pushes;
                 INSERT INTO thread_pending_prs VALUES
                    ('tb-1', 'github.com/o/r', 'bound', '[\"a1\",\"a2\"]', 1, 2, 5, 'OPEN', 'u5', 3, 'Five', 1, 4, 2, 0, 0, 1),
                    ('tb-1', 'github.com/o/r', 'done', '[\"c\"]', 1, 2, 6, 'MERGED', 'u6', 3, 'Six', 0, 1, 1, 40, 30, 1),
                    ('tb-1', 'github.com/o/r', 'unbound', '[\"b\"]', 1, 2, NULL, NULL, NULL, 0, '', 0, 0, 0, 0, 0, 0),
                    ('tb-gone', 'github.com/o/r', 'orphan', '[\"d\"]', 1, 2, 9, 'OPEN', 'u9', 3, '', 0, 0, 0, 0, 0, 0);",
            )
            .unwrap();
        }
        // Opening twice shows the migration runs once and leaves the result alone.
        drop(Store::open(&db).unwrap());
        let store = Store::open(&db).unwrap();
        let rows = store.list_pending_prs().unwrap();
        assert_eq!(
            rows.iter()
                .map(|r| (r.branch.as_str(), r.waiting_sha.as_str(), r.confirmed_at))
                .collect::<Vec<_>>(),
            [("bound", "a2", 1), ("done", "", 1), ("unbound", "b", 0)]
        );
        assert_eq!(rows[0].shas, ["a1", "a2"]);
        assert_eq!(
            rows[0].prs,
            [ThreadPr {
                number: 5,
                state: "OPEN".into(),
                url: Some("u5".into()),
                title: "Five".into(),
                is_draft: true,
                additions: 4,
                deletions: 2,
                checked_at: 3,
                consumed_at: 0,
                caused_settle_at: 0,
            }]
        );
        assert_eq!(
            (rows[1].prs[0].consumed_at, rows[1].prs[0].caused_settle_at),
            (40, 30)
        );
        assert!(rows[2].prs.is_empty());
        assert!(!Store::table_exists(&store.conn_lock(), "thread_pending_prs").unwrap());
    }

    #[test]
    fn unchanged_cache_writes_prune_and_wal_truncate() {
        let dir = TempDir::new().unwrap();
        let db_path = dir.path().join("state.db");
        let wal_path = dir.path().join("state.db-wal");
        let store = Store::open(&db_path).unwrap();
        let events = EventBus::new(16);
        let missing_dir = dir.path().join("missing-non-git-dir");
        let missing_str = missing_dir.to_string_lossy().to_string();

        let rec = GitInfoRecord {
            cwd: missing_str.clone(),
            is_git: false,
            checked_at: 1_000,
            ..Default::default()
        };
        assert!(
            store
                .upsert_git_cache_if_changed_with_bus("core-test", &rec, Some(&events))
                .unwrap()
                .1
        );
        let seq_after_insert = store.head_seq().unwrap();
        let changes_before = store.conn_lock().total_changes();

        let rec2 = GitInfoRecord {
            checked_at: 2_000,
            ..rec.clone()
        };
        assert!(
            !store
                .upsert_git_cache_if_changed_with_bus("core-test", &rec2, Some(&events))
                .unwrap()
                .1
        );
        assert_eq!(
            store.conn_lock().total_changes(),
            changes_before,
            "unchanged git_cache touch must perform zero SQLite writes"
        );
        assert_eq!(store.head_seq().unwrap(), seq_after_insert);
        let snap = store
            .snapshot("core-test", Vec::new(), Value::Null)
            .unwrap();
        assert_eq!(
            snap.git_cache[&format!("local::{missing_str}")].checked_at,
            2_000
        );

        store
            .upsert_session(&mk_session("tb-unchanged", "Static"))
            .unwrap();
        let seq_before_noop = store.head_seq().unwrap();
        store
            .transition_session_with(
                "tb-unchanged",
                MutationPolicy::ExistingOnly,
                |st| Ok((st.unwrap(), false)),
                |_, _| Ok(()),
            )
            .unwrap();
        assert_eq!(
            store.head_seq().unwrap(),
            seq_before_noop,
            "no-op transition must not bump head_seq or emit event"
        );

        {
            let conn = store.conn_lock();
            conn.execute(
                "INSERT INTO deleted_projects(key, deleted_at) VALUES (?1, ?2)",
                params!["proj-tombstone", 1_000_i64],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO thread_pushes(tab_id, repo, branch, first_pushed_at, last_pushed_at)
                 VALUES (?1, ?2, ?3, 1000, 1000)",
                params!["tb-unchanged", "github.com/o/r", "feat/x"],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO thread_prs(tab_id, repo, branch, number, state, url, checked_at, title, additions, consumed_at, caused_settle_at)
                 VALUES (?1, ?2, ?3, 42, 'MERGED', 'https://github.com/o/r/pull/42', 1000, 'Merged PR', 1, 1000, 1000)",
                params!["tb-unchanged", "github.com/o/r", "feat/x"],
            )
            .unwrap();
        }
        store.cache_write().invalidate_tables();

        let removed = store
            .prune_stale_caches(&HashSet::new(), 1_000_000_000_000)
            .unwrap();
        assert!(removed >= 1, "dead non-git cache row should be pruned");
        assert!(store.list_git_cache().unwrap().is_empty());
        assert!(
            store
                .list_deleted_projects()
                .unwrap()
                .contains("proj-tombstone"),
            "explicit project removal tombstones must remain durable across maintenance"
        );
        assert_eq!(
            store.list_pending_prs().unwrap().len(),
            1,
            "consumed PR attribution rows must remain durable across maintenance"
        );

        store.checkpoint_and_vacuum(true).unwrap();
        let wal_len = std::fs::metadata(&wal_path).map(|m| m.len()).unwrap_or(0);
        assert_eq!(wal_len, 0, "checkpoint_and_vacuum(true) must truncate WAL");
    }

    #[test]
    fn projects_icon_additive_migration_and_roundtrip() {
        let dir = TempDir::new().unwrap();
        let db_path = dir.path().join("no_icon_v2.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "PRAGMA user_version = 2;
                 CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 INSERT INTO meta(key, value) VALUES ('schema_version', '2');
                 CREATE TABLE projects (
                    key TEXT PRIMARY KEY, folder TEXT NOT NULL, name TEXT NOT NULL,
                    custom_name INTEGER NOT NULL DEFAULT 0, color TEXT,
                    custom_color INTEGER NOT NULL DEFAULT 0, favicon_path TEXT NOT NULL DEFAULT '',
                    favicon_checked_at INTEGER NOT NULL DEFAULT 0, sort_order INTEGER NOT NULL DEFAULT 0,
                    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER
                 );
                 CREATE TABLE threads (tab_id TEXT PRIMARY KEY, space_id TEXT NOT NULL DEFAULT '', title TEXT NOT NULL, title_source TEXT NOT NULL DEFAULT 'auto', last_seen_tab_name TEXT NOT NULL DEFAULT '', jsonl_title TEXT NOT NULL DEFAULT '', jsonl_title_checked_at INTEGER NOT NULL DEFAULT 0, session_discovery_checked_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_activity_at INTEGER NOT NULL, last_status TEXT NOT NULL DEFAULT 'idle', working_since INTEGER, working_left_at INTEGER, settled INTEGER NOT NULL DEFAULT 0, settled_at INTEGER, settled_reason TEXT, settled_while_working INTEGER NOT NULL DEFAULT 0, snoozed_until INTEGER, snoozed_at INTEGER, woke_from_snooze INTEGER NOT NULL DEFAULT 0, pinned_at INTEGER, archived_at INTEGER, seen_turn INTEGER NOT NULL DEFAULT 0, last_turn INTEGER NOT NULL DEFAULT 0, unread INTEGER NOT NULL DEFAULT 0, unloaded INTEGER NOT NULL DEFAULT 0, unloaded_at INTEGER, dormant_pane_synced INTEGER NOT NULL DEFAULT 1, pending_close_panes_json TEXT NOT NULL DEFAULT '[]', shelf_state TEXT NOT NULL DEFAULT 'active', settled_active_anchor TEXT, status_kind TEXT, status_msg TEXT, status_progress INTEGER, last_known_agent TEXT, revision INTEGER NOT NULL DEFAULT 0, live_agent TEXT, live_session_id TEXT, live_session_file TEXT, agent_started_at_ms INTEGER, turn_starts INTEGER NOT NULL DEFAULT 0);
                 CREATE TABLE thread_snapshots (tab_id TEXT PRIMARY KEY REFERENCES threads(tab_id) ON DELETE CASCADE, agent TEXT NOT NULL, session_id TEXT NOT NULL DEFAULT '', session_file TEXT NOT NULL DEFAULT '', session_file_exists INTEGER NOT NULL DEFAULT 0, cwd TEXT NOT NULL DEFAULT '', branch TEXT, is_scratch INTEGER NOT NULL DEFAULT 0, title TEXT NOT NULL DEFAULT '', preview_lines_json TEXT NOT NULL DEFAULT '[]', captured_at INTEGER NOT NULL, secondary_panes_json TEXT NOT NULL DEFAULT '[]', pane_layout_json TEXT);
                 CREATE TABLE machine_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
                 CREATE TABLE git_cache (cwd TEXT PRIMARY KEY, checked_at INTEGER NOT NULL, is_git INTEGER NOT NULL DEFAULT 0, root TEXT NOT NULL DEFAULT '', common_dir TEXT, branch TEXT, is_worktree INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0, ahead_count INTEGER NOT NULL DEFAULT 0, ahead_known INTEGER NOT NULL DEFAULT 0, canonical_cwd TEXT, repo_identity TEXT, remote_url TEXT, remote_forge TEXT, remote_slug TEXT, default_branch TEXT);
                 CREATE TABLE pr_cache (root TEXT NOT NULL, branch TEXT NOT NULL, checked_at INTEGER NOT NULL, none INTEGER NOT NULL DEFAULT 1, number INTEGER, title TEXT, url TEXT, state TEXT, is_draft INTEGER, head_ref_name TEXT, base_ref_name TEXT, additions INTEGER, deletions INTEGER, PRIMARY KEY (root, branch));
                 CREATE TABLE event_log (seq INTEGER PRIMARY KEY, kind TEXT NOT NULL, entity_id TEXT NOT NULL, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL);
                 CREATE TABLE deleted_tabs (tab_id TEXT PRIMARY KEY, deleted_at INTEGER NOT NULL);
                 CREATE TABLE deleted_projects (key TEXT PRIMARY KEY, deleted_at INTEGER NOT NULL);
                 INSERT INTO projects(key, folder, name, created_at, updated_at) VALUES ('local::/tmp/p1', '/tmp/p1', 'p1', 10, 10);",
            )
            .unwrap();
        }
        let store = Store::open(&db_path).unwrap();
        let mut p1 = store.get_project("local::/tmp/p1").unwrap().unwrap();
        assert_eq!(p1.icon, None);
        p1.icon = Some("cpu".into());
        p1.updated_at = 20;
        store.upsert_project(&p1).unwrap();
        assert_eq!(
            store
                .get_project("local::/tmp/p1")
                .unwrap()
                .unwrap()
                .icon
                .as_deref(),
            Some("cpu")
        );
    }

    #[test]
    fn migrate_legacy_project_colors_updates_only_auto_assigned_muddy_colors() {
        let dir = TempDir::new().unwrap();
        let db_path = dir.path().join("legacy_colors.db");
        {
            let store = Store::open(&db_path).unwrap();
            let conn = store.conn_lock();
            conn.execute(
                "INSERT INTO projects(key, folder, name, custom_name, color, custom_color, favicon_path, favicon_checked_at, sort_order, created_at, updated_at)
                 VALUES ('local::/tmp/auto', '/tmp/auto', 'auto', 0, '#427300', 0, '', 0, 1, 10, 10)",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO projects(key, folder, name, custom_name, color, custom_color, favicon_path, favicon_checked_at, sort_order, created_at, updated_at)
                 VALUES ('local::/tmp/custom', '/tmp/custom', 'custom', 0, '#427300', 1, '', 0, 2, 10, 10)",
                [],
            )
            .unwrap();
        }
        let reopened = Store::open(&db_path).unwrap();
        let auto_proj = reopened.get_project("local::/tmp/auto").unwrap().unwrap();
        let custom_proj = reopened.get_project("local::/tmp/custom").unwrap().unwrap();
        assert_ne!(
            auto_proj.color.as_deref(),
            Some("#427300"),
            "auto-assigned legacy muddy color must be migrated"
        );
        assert_eq!(
            custom_proj.color.as_deref(),
            Some("#427300"),
            "user custom_color = 1 must be preserved"
        );
    }

    #[test]
    fn v2_to_v3_migration_backups_converts_woke_and_baselines_idempotently() {
        let dir = TempDir::new().unwrap();
        let db_path = dir.path().join("upgrade_v2.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "PRAGMA user_version = 2;
                 CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 INSERT INTO meta(key, value) VALUES ('schema_version', '2');
                 INSERT INTO meta(key, value) VALUES ('shelved_child_snapshots', '{\"tb-settled\":{\"t-child-1\":\"idle\"}}');
                 CREATE TABLE projects (key TEXT PRIMARY KEY, folder TEXT NOT NULL, name TEXT NOT NULL, custom_name INTEGER NOT NULL DEFAULT 0, color TEXT, custom_color INTEGER NOT NULL DEFAULT 0, favicon_path TEXT NOT NULL DEFAULT '', favicon_checked_at INTEGER NOT NULL DEFAULT 0, sort_order INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER);
                 CREATE TABLE threads (tab_id TEXT PRIMARY KEY, space_id TEXT NOT NULL DEFAULT '', title TEXT NOT NULL, title_source TEXT NOT NULL DEFAULT 'auto', last_seen_tab_name TEXT NOT NULL DEFAULT '', jsonl_title TEXT NOT NULL DEFAULT '', jsonl_title_checked_at INTEGER NOT NULL DEFAULT 0, session_discovery_checked_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_activity_at INTEGER NOT NULL, last_status TEXT NOT NULL DEFAULT 'idle', working_since INTEGER, working_left_at INTEGER, settled INTEGER NOT NULL DEFAULT 0, settled_at INTEGER, settled_reason TEXT, settled_while_working INTEGER NOT NULL DEFAULT 0, snoozed_until INTEGER, snoozed_at INTEGER, woke_from_snooze INTEGER NOT NULL DEFAULT 0, pinned_at INTEGER, archived_at INTEGER, seen_turn INTEGER NOT NULL DEFAULT 0, last_turn INTEGER NOT NULL DEFAULT 0, unread INTEGER NOT NULL DEFAULT 0, unloaded INTEGER NOT NULL DEFAULT 0, unloaded_at INTEGER, dormant_pane_synced INTEGER NOT NULL DEFAULT 1, pending_close_panes_json TEXT NOT NULL DEFAULT '[]', shelf_state TEXT NOT NULL DEFAULT 'active', settled_active_anchor TEXT, status_kind TEXT, status_msg TEXT, status_progress INTEGER, last_known_agent TEXT, revision INTEGER NOT NULL DEFAULT 0, live_agent TEXT, live_session_id TEXT, live_session_file TEXT, agent_started_at_ms INTEGER, turn_starts INTEGER NOT NULL DEFAULT 0);
                 CREATE TABLE thread_snapshots (tab_id TEXT PRIMARY KEY REFERENCES threads(tab_id) ON DELETE CASCADE, agent TEXT NOT NULL, session_id TEXT NOT NULL DEFAULT '', session_file TEXT NOT NULL DEFAULT '', session_file_exists INTEGER NOT NULL DEFAULT 0, cwd TEXT NOT NULL DEFAULT '', branch TEXT, is_scratch INTEGER NOT NULL DEFAULT 0, title TEXT NOT NULL DEFAULT '', preview_lines_json TEXT NOT NULL DEFAULT '[]', captured_at INTEGER NOT NULL, secondary_panes_json TEXT NOT NULL DEFAULT '[]', pane_layout_json TEXT, pending_session_id TEXT);
                 CREATE TABLE machine_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
                 CREATE TABLE git_cache (cwd TEXT PRIMARY KEY, checked_at INTEGER NOT NULL, is_git INTEGER NOT NULL DEFAULT 0, root TEXT NOT NULL DEFAULT '', common_dir TEXT, branch TEXT, is_worktree INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0, ahead_count INTEGER NOT NULL DEFAULT 0, ahead_known INTEGER NOT NULL DEFAULT 0);
                 CREATE TABLE pr_cache (root TEXT NOT NULL, branch TEXT NOT NULL, checked_at INTEGER NOT NULL, none INTEGER NOT NULL DEFAULT 1, number INTEGER, title TEXT, url TEXT, state TEXT, is_draft INTEGER, head_ref_name TEXT, base_ref_name TEXT, additions INTEGER, deletions INTEGER, PRIMARY KEY (root, branch));
                 CREATE TABLE event_log (seq INTEGER PRIMARY KEY, kind TEXT NOT NULL, entity_id TEXT NOT NULL, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL);
                 CREATE TABLE deleted_tabs (tab_id TEXT PRIMARY KEY, deleted_at INTEGER NOT NULL);
                 CREATE TABLE deleted_projects (key TEXT PRIMARY KEY, deleted_at INTEGER NOT NULL);
                 INSERT INTO threads(tab_id, space_id, title, created_at, updated_at, last_activity_at, woke_from_snooze, shelf_state)
                 VALUES ('tb-woke', 'sp1', 'Woke v2', 100, 5000, 5000, 1, 'active');
                 INSERT INTO threads(tab_id, space_id, title, created_at, updated_at, last_activity_at, settled, settled_at, settled_reason, shelf_state)
                 VALUES ('tb-settled', 'sp1', 'Settled v2', 100, 6000, 6000, 1, 6000, 'manual', 'settled');
                 INSERT INTO thread_snapshots(tab_id, agent, session_id, pending_session_id, cwd, title, captured_at, secondary_panes_json)
                 VALUES (
                    'tb-woke', 'claude', 'sid-cur', 'sid-next', '/repo', 'Woke v2', 5000,
                    '[{\"agent\":\"codex\",\"sessionId\":\"sec-sid-1\",\"pendingSessionId\":\"sec-next-1\",\"sessionFile\":\"/tmp/sec.jsonl\",\"sessionFileExists\":true,\"cwd\":\"/repo/sub\",\"branch\":\"feat\",\"title\":\"Sub pane\"}]'
                 );",
            )
            .unwrap();
        }

        let store = Store::open(&db_path).unwrap();
        let bak_path = dir.path().join("upgrade_v2.db.v2.bak");
        assert!(bak_path.is_file(), "v2 backup must be created");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&bak_path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "v2 backup must be 0600");
        }
        assert_eq!(
            store.get_meta("schema_version").unwrap().as_deref(),
            Some("3")
        );
        assert!(store.get_meta("shelved_child_snapshots").unwrap().is_none());

        let (woke, _) = store.get_session("tb-woke").unwrap().unwrap();
        let sig = woke
            .wake()
            .expect("woke_from_snooze must migrate to TimerExpired");
        assert!(matches!(sig.origin, WakeOrigin::TimerExpired { .. }));
        assert_eq!(woke.snapshot().unwrap().transcript_id, "sid-cur");
        assert_eq!(
            woke.snapshot().unwrap().pending_transcript_id.as_deref(),
            Some("sid-next")
        );
        let sec = &woke.snapshot().unwrap().secondary_panes;
        assert_eq!(sec.len(), 1);
        assert_eq!(sec[0].transcript_id, "sec-sid-1");
        assert_eq!(sec[0].pending_transcript_id.as_deref(), Some("sec-next-1"));
        assert_eq!(sec[0].transcript_file, "/tmp/sec.jsonl");
        assert!(sec[0].transcript_file_exists);

        let (settled, _) = store.get_session("tb-settled").unwrap().unwrap();
        assert_eq!(
            settled
                .child_baseline()
                .and_then(|b| b.get("t-child-1"))
                .map(String::as_str),
            Some("idle")
        );
        drop(store);

        // Second open is idempotent and does not recreate or overwrite .v2.bak.
        let store2 = Store::open(&db_path).unwrap();
        assert!(store2.get_session("tb-woke").unwrap().is_some());
    }

    #[test]
    fn future_schema_version_fails_closed() {
        let dir = TempDir::new().unwrap();
        let db_path = dir.path().join("future.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch("PRAGMA user_version = 4;").unwrap();
        }
        let err = Store::open(&db_path).err().expect("v4 DB must fail closed");
        assert!(matches!(err, StoreError::UnsupportedSchemaVersion(4)));
    }

    #[test]
    fn v3_db_without_workspace_folder_migrates_and_roundtrips() {
        let dir = TempDir::new().unwrap();
        let db_path = dir.path().join("v3_no_wf.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "PRAGMA user_version = 3;
                 CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 INSERT INTO meta(key, value) VALUES ('schema_version', '3');
                 CREATE TABLE projects (key TEXT PRIMARY KEY, folder TEXT NOT NULL, name TEXT NOT NULL, custom_name INTEGER NOT NULL DEFAULT 0, color TEXT, custom_color INTEGER NOT NULL DEFAULT 0, favicon_path TEXT NOT NULL DEFAULT '', favicon_checked_at INTEGER NOT NULL DEFAULT 0, icon TEXT, sort_order INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER);
                 CREATE TABLE sessions (
                    tab_id TEXT PRIMARY KEY,
                    space_id TEXT NOT NULL DEFAULT '',
                    title TEXT NOT NULL,
                    title_source TEXT NOT NULL DEFAULT 'auto',
                    last_seen_tab_name TEXT NOT NULL DEFAULT '',
                    jsonl_title TEXT NOT NULL DEFAULT '',
                    jsonl_title_checked_at INTEGER NOT NULL DEFAULT 0,
                    session_discovery_checked_at INTEGER NOT NULL DEFAULT 0,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    last_activity_at INTEGER NOT NULL,
                    shelf_state TEXT NOT NULL DEFAULT 'active',
                    pinned_at INTEGER,
                    settled_at INTEGER,
                    settled_reason TEXT,
                    settled_active_anchor TEXT,
                    snoozed_at INTEGER,
                    snoozed_until INTEGER,
                    archived_at INTEGER,
                    child_baseline_json TEXT,
                    dormant INTEGER NOT NULL DEFAULT 0,
                    unloaded_at INTEGER,
                    last_status TEXT NOT NULL DEFAULT 'idle',
                    working_since INTEGER,
                    working_left_at INTEGER,
                    status_kind TEXT,
                    status_msg TEXT,
                    status_progress INTEGER,
                    wake_seq INTEGER,
                    wake_origin_json TEXT,
                    wake_at_ms INTEGER,
                    wake_awaiting_restore_settle INTEGER NOT NULL DEFAULT 0,
                    wake_restore_grace_until_ms INTEGER,
                    next_wake_seq INTEGER NOT NULL DEFAULT 1,
                    unread INTEGER NOT NULL DEFAULT 0,
                    seen_turn INTEGER NOT NULL DEFAULT 0,
                    last_turn INTEGER NOT NULL DEFAULT 0,
                    turn_starts INTEGER NOT NULL DEFAULT 0,
                    last_known_agent TEXT,
                    live_agent TEXT,
                    transcript_id TEXT,
                    transcript_file TEXT,
                    agent_started_at_ms INTEGER,
                    revision INTEGER NOT NULL DEFAULT 0
                 );
                 CREATE TABLE session_snapshots (tab_id TEXT PRIMARY KEY, agent TEXT NOT NULL, transcript_id TEXT NOT NULL DEFAULT '', pending_transcript_id TEXT, transcript_file TEXT NOT NULL DEFAULT '', transcript_file_exists INTEGER NOT NULL DEFAULT 0, cwd TEXT NOT NULL DEFAULT '', branch TEXT, is_scratch INTEGER NOT NULL DEFAULT 0, title TEXT NOT NULL DEFAULT '', preview_lines_json TEXT NOT NULL DEFAULT '[]', captured_at INTEGER NOT NULL, secondary_panes_json TEXT NOT NULL DEFAULT '[]', pane_layout_json TEXT);
                 CREATE TABLE machine_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
                 CREATE TABLE git_cache (cwd TEXT PRIMARY KEY, checked_at INTEGER NOT NULL, is_git INTEGER NOT NULL DEFAULT 0, root TEXT NOT NULL DEFAULT '', common_dir TEXT, branch TEXT, is_worktree INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0, ahead_count INTEGER NOT NULL DEFAULT 0, ahead_known INTEGER NOT NULL DEFAULT 0, canonical_cwd TEXT, repo_identity TEXT, remote_url TEXT, remote_forge TEXT, remote_slug TEXT, default_branch TEXT);
                 CREATE TABLE pr_cache (root TEXT NOT NULL, branch TEXT NOT NULL, checked_at INTEGER NOT NULL, none INTEGER NOT NULL DEFAULT 1, number INTEGER, title TEXT, url TEXT, state TEXT, is_draft INTEGER, head_ref_name TEXT, base_ref_name TEXT, additions INTEGER, deletions INTEGER, PRIMARY KEY (root, branch));
                 CREATE TABLE event_log (seq INTEGER PRIMARY KEY, kind TEXT NOT NULL, entity_id TEXT NOT NULL, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL);
                 CREATE TABLE deleted_tabs (tab_id TEXT PRIMARY KEY, deleted_at INTEGER NOT NULL);
                 CREATE TABLE deleted_projects (key TEXT PRIMARY KEY, deleted_at INTEGER NOT NULL);",
            )
            .unwrap();
        }

        let store = Store::open(&db_path).unwrap();
        let mut row = mk_session("tb-wf", "WF").to_persisted_row();
        row.workspace_folder = "/tmp/wt-path".into();
        let agg = SessionAggregate::from_persisted_row(row);
        store.upsert_session(&agg).unwrap();
        let (loaded, _) = store.get_session("tb-wf").unwrap().unwrap();
        assert_eq!(loaded.workspace_folder(), "/tmp/wt-path");
    }

    #[test]
    fn awaiting_children_since_persists_and_migrates_existing_v3_tables() {
        let dir = TempDir::new().unwrap();
        let db_path = dir.path().join("existing_v3_no_await_col.db");
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "PRAGMA user_version = 3;
                 CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 INSERT INTO meta(key, value) VALUES ('schema_version', '3');
                 CREATE TABLE projects (key TEXT PRIMARY KEY, folder TEXT NOT NULL, name TEXT NOT NULL, custom_name INTEGER NOT NULL DEFAULT 0, color TEXT, custom_color INTEGER NOT NULL DEFAULT 0, favicon_path TEXT NOT NULL DEFAULT '', favicon_checked_at INTEGER NOT NULL DEFAULT 0, icon TEXT, sort_order INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, archived_at INTEGER);
                 CREATE TABLE sessions (tab_id TEXT PRIMARY KEY, space_id TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '', title_source TEXT NOT NULL DEFAULT 'auto', last_seen_tab_name TEXT NOT NULL DEFAULT '', jsonl_title TEXT NOT NULL DEFAULT '', jsonl_title_checked_at INTEGER NOT NULL DEFAULT 0, session_discovery_checked_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_activity_at INTEGER NOT NULL, shelf_state TEXT NOT NULL DEFAULT 'active', pinned_at INTEGER, settled_at INTEGER, settled_reason TEXT, settled_active_anchor TEXT, snoozed_at INTEGER, snoozed_until INTEGER, archived_at INTEGER, child_baseline_json TEXT, dormant INTEGER NOT NULL DEFAULT 0, unloaded_at INTEGER, last_status TEXT NOT NULL DEFAULT 'idle', working_since INTEGER, working_left_at INTEGER, status_kind TEXT, status_msg TEXT, status_progress INTEGER, wake_seq INTEGER, wake_origin_json TEXT, wake_at_ms INTEGER, wake_awaiting_restore_settle INTEGER NOT NULL DEFAULT 0, wake_restore_grace_until_ms INTEGER, next_wake_seq INTEGER NOT NULL DEFAULT 1, unread INTEGER NOT NULL DEFAULT 0, seen_turn INTEGER NOT NULL DEFAULT 0, last_turn INTEGER NOT NULL DEFAULT 0, turn_starts INTEGER NOT NULL DEFAULT 0, last_known_agent TEXT, live_agent TEXT, transcript_id TEXT, transcript_file TEXT, agent_started_at_ms INTEGER, revision INTEGER NOT NULL DEFAULT 1);
                 CREATE TABLE session_snapshots (tab_id TEXT PRIMARY KEY REFERENCES sessions(tab_id) ON DELETE CASCADE, agent TEXT NOT NULL, transcript_id TEXT NOT NULL DEFAULT '', transcript_file TEXT NOT NULL DEFAULT '', transcript_file_exists INTEGER NOT NULL DEFAULT 0, cwd TEXT NOT NULL DEFAULT '', branch TEXT, is_scratch INTEGER NOT NULL DEFAULT 0, title TEXT NOT NULL DEFAULT '', preview_lines_json TEXT NOT NULL DEFAULT '[]', captured_at INTEGER NOT NULL, secondary_panes_json TEXT NOT NULL DEFAULT '[]', pane_layout_json TEXT, pending_transcript_id TEXT);
                 CREATE TABLE machine_settings (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL);
                 CREATE TABLE git_cache (cwd TEXT PRIMARY KEY, checked_at INTEGER NOT NULL, is_git INTEGER NOT NULL DEFAULT 0, root TEXT NOT NULL DEFAULT '', common_dir TEXT, branch TEXT, is_worktree INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0, ahead_count INTEGER NOT NULL DEFAULT 0, ahead_known INTEGER NOT NULL DEFAULT 0);
                 CREATE TABLE pr_cache (root TEXT NOT NULL, branch TEXT NOT NULL, checked_at INTEGER NOT NULL, none INTEGER NOT NULL DEFAULT 1, number INTEGER, title TEXT, url TEXT, state TEXT, is_draft INTEGER, head_ref_name TEXT, base_ref_name TEXT, additions INTEGER, deletions INTEGER, PRIMARY KEY (root, branch));
                 CREATE TABLE event_log (seq INTEGER PRIMARY KEY, kind TEXT NOT NULL, entity_id TEXT NOT NULL, payload_json TEXT NOT NULL, created_at INTEGER NOT NULL);
                 CREATE TABLE deleted_tabs (tab_id TEXT PRIMARY KEY, deleted_at INTEGER NOT NULL);
                 CREATE TABLE deleted_projects (key TEXT PRIMARY KEY, deleted_at INTEGER NOT NULL);
                 INSERT INTO sessions(tab_id, space_id, title, created_at, updated_at, last_activity_at, shelf_state)
                 VALUES ('tb-old-v3', 'sp1', 'Old v3', 100, 1000, 1000, 'active');",
            )
            .unwrap();
        }
        let store = Store::open(&db_path).unwrap();
        let (old, _) = store.get_session("tb-old-v3").unwrap().unwrap();
        assert!(old.awaiting_children_since().is_none());
        // Legacy v3 row without activated_at column falls back to last_activity_at (1000).
        assert_eq!(old.to_persisted_row().activated_at, Some(1000));

        let mut row = SessionAggregate::new_default("tb-await", 2000).to_persisted_row();
        row.awaiting_children_since = Some(2500);
        row.last_activity_at = 500;
        row.activated_at = Some(2400);
        store
            .upsert_session(&SessionAggregate::from_persisted_row(row))
            .unwrap();
        drop(store);

        let store2 = Store::open(&db_path).unwrap();
        let (reloaded, _) = store2.get_session("tb-await").unwrap().unwrap();
        assert_eq!(reloaded.awaiting_children_since(), Some(2500));
        assert_eq!(reloaded.to_persisted_row().activated_at, Some(2400));
        assert_eq!(reloaded.last_activity_at(), 500);
    }

    #[test]
    fn first_layout_after_the_upgrade_proves_no_tab_closed() {
        let dir = TempDir::new().unwrap();
        let db_path = dir.path().join("state.db");
        let terminal_tabs = ["adopt:tb:gone", "adopt:tb:asleep"];
        {
            let store = Store::open(&db_path).unwrap();
            for id in ["tb-kept", "tb-dead", "tb-gone"]
                .iter()
                .chain(&terminal_tabs)
            {
                store.upsert_session(&mk_session(id, id)).unwrap();
            }
            store
                .conn_lock()
                .execute_batch(
                    "ALTER TABLE sessions DROP COLUMN layout_doc;
                     ALTER TABLE sessions DROP COLUMN layout_core_id;",
                )
                .unwrap();
        }
        let store = Store::open(&db_path).unwrap();
        let doc = DocRevision {
            core_id: Some("core-a"),
            version: 7,
        };
        let listed = HashMap::from([
            ("tb-kept", true),
            ("tb-dead", false),
            ("adopt:tb:asleep", true),
        ]);
        let survey = store.observe_layout(doc, &listed, |_, _| false).unwrap();
        let mut earlier: Vec<_> = survey.earlier.into_iter().collect();
        earlier.sort();
        assert_eq!(earlier, ["adopt:tb:gone", "tb-dead", "tb-gone"]);
        assert!(survey.foreign_terminal_ids.is_empty());
    }

    #[test]
    fn renamed_session_keeps_what_is_stored_for_it() {
        let store = Store::open_in_memory().unwrap();
        let mut row = mk_session("adopt:tb:t1", "Old").to_persisted_row();
        row.snapshot = Some(SessionSnapshot {
            tab_id: "adopt:tb:t1".into(),
            transcript_id: "sid".into(),
            ..Default::default()
        });
        store
            .upsert_session(&SessionAggregate::from_persisted_row(row))
            .unwrap();
        store
            .conn_lock()
            .execute_batch(
                "INSERT INTO thread_pushes(tab_id, repo, branch, first_pushed_at, last_pushed_at)
                 VALUES ('adopt:tb:t1', 'o/r', 'b', 1, 1);
                 INSERT INTO thread_prs(tab_id, repo, branch, number, state)
                 VALUES ('adopt:tb:t1', 'o/r', 'b', 5, 'OPEN');",
            )
            .unwrap();
        let (_, (renamed, prs, _)) = store
            .rename_session("adopt:tb:t1", "tb-new")
            .unwrap()
            .unwrap();
        assert_eq!(renamed.id(), "tb-new");
        assert_eq!(renamed.snapshot().unwrap().transcript_id, "sid");
        assert_eq!(prs.len(), 1);
        assert!(store.get_session("adopt:tb:t1").unwrap().is_none());
        let pushes: i64 = store
            .conn_lock()
            .query_row(
                "SELECT count(*) FROM thread_pushes WHERE tab_id = 'tb-new'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(pushes, 1);
        assert!(store.rename_session("tb-gone", "tb-x").unwrap().is_none());
    }
}
