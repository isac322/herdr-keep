use crate::domain::settings::{FleetSettingEntry, PROJECT_OVERRIDE_MAP_KEYS};
use crate::domain::terminal_tree::EffectiveThreadView;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct SchemaRange {
    pub min: u32,
    pub max: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ClientIdentity {
    #[serde(default = "default_client_kind")]
    pub kind: String,
    #[serde(default = "default_client_name")]
    pub name: String,
    #[serde(default)]
    pub version: String,
    pub schema_version: u32,
    #[serde(default = "default_true", alias = "subscribeEvents")]
    pub subscribe_events: bool,
}

fn default_client_kind() -> String {
    "unknown".to_string()
}

fn default_client_name() -> String {
    "client".to_string()
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TargetSpec {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_core: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ResolvedTarget {
    Local,
    RemoteCore(String),
    RemoteMachine(String),
}

impl TargetSpec {
    pub fn resolve(&self, local_core_id: &str) -> ResolvedTarget {
        if let Some(ref cid) = self.target_core {
            let trimmed = cid.trim();
            if !trimmed.is_empty()
                && trimmed != "local"
                && trimmed != "all"
                && trimmed != local_core_id
            {
                return ResolvedTarget::RemoteCore(trimmed.to_string());
            }
        }
        if let Some(ref m) = self.machine {
            let trimmed = m.trim();
            if !trimmed.is_empty() && trimmed != "local" && trimmed != "all" {
                return ResolvedTarget::RemoteMachine(trimmed.to_string());
            }
        }
        ResolvedTarget::Local
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectRecord {
    pub key: String,
    pub folder: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine: Option<String>,
    pub name: String,
    #[serde(default)]
    pub custom_name: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(default)]
    pub custom_color: bool,
    #[serde(default)]
    pub favicon_path: String,
    #[serde(default)]
    pub favicon_checked_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default)]
    pub sort_order: i32,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_at: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PendingClosePane {
    pub pane: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SecondaryPaneSnapshot {
    pub agent: String,
    #[serde(default)]
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_session_id: Option<String>,
    #[serde(default)]
    pub session_file: String,
    #[serde(default)]
    pub session_file_exists: bool,
    #[serde(default)]
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default)]
    pub title: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum PaneLayoutNode {
    Split {
        #[serde(rename = "type")]
        split_type: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        size: Option<Value>,
        children: Vec<PaneLayoutNode>,
    },
    Leaf {
        slot_index: usize,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        size: Option<Value>,
    },
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSnapshot {
    pub tab_id: String,
    pub agent: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine: Option<String>,
    #[serde(default)]
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_session_id: Option<String>,
    #[serde(default)]
    pub session_file: String,
    #[serde(default)]
    pub session_file_exists: bool,
    #[serde(default)]
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default)]
    pub is_scratch: bool,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub preview_lines: Vec<String>,
    #[serde(default)]
    pub captured_at: i64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub secondary_panes: Vec<SecondaryPaneSnapshot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane_layout: Option<PaneLayoutNode>,
}

fn is_zero_i64(n: &i64) -> bool {
    *n == 0
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ThreadRecord {
    pub id: String,
    #[serde(default)]
    pub space_id: String,
    pub title: String,
    #[serde(default = "default_auto")]
    pub title_source: String,
    #[serde(default)]
    pub _last_seen_tab_name: String,
    #[serde(default)]
    pub jsonl_title: String,
    #[serde(default)]
    pub jsonl_title_checked_at: i64,
    #[serde(default)]
    pub session_discovery_checked_at: i64,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default)]
    pub last_activity_at: i64,
    #[serde(default = "default_idle")]
    pub last_status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub working_since: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub working_left_at: Option<i64>,
    #[serde(default)]
    pub settled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settled_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settled_reason: Option<String>,
    #[serde(default)]
    pub settled_while_working: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snoozed_until: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snoozed_at: Option<i64>,
    #[serde(default)]
    pub woke_from_snooze: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_at: Option<i64>,
    #[serde(default)]
    pub seen_turn: i64,
    #[serde(default)]
    pub last_turn: i64,
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub turn_starts: i64,
    #[serde(default)]
    pub unread: bool,
    #[serde(default)]
    pub unloaded: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unloaded_at: Option<i64>,
    #[serde(default = "default_true")]
    pub dormant_pane_synced: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pending_close_panes: Vec<PendingClosePane>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<ThreadSnapshot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shelf: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settled_active_anchor: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_msg: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_progress: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_known_agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live_agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live_session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live_session_file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_started_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "is_zero_i64")]
    pub revision: i64,
    /// Branches this thread pushed and the PRs they resolved to (`thread_pending_prs`). Read-only: filled in by
    /// the store whenever it loads or sends the thread (an empty list when there are none); writes never come
    /// from this field. `None` only for a record from a daemon that predates it, so clients can tell "no PRs"
    /// apart from "unknown".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tracked_prs: Option<Vec<TrackedPr>>,
}

/// A branch a thread pushed, and the pull request it resolved to once one exists.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrackedPr {
    /// `HOST/OWNER/REPO`.
    pub repo: String,
    pub branch: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub number: Option<i64>,
    /// `OPEN`, `MERGED` or `CLOSED`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub title: String,
    #[serde(default)]
    pub is_draft: bool,
    #[serde(default)]
    pub additions: i64,
    #[serde(default)]
    pub deletions: i64,
    #[serde(default)]
    pub last_pushed_at: i64,
    /// The `settledAt` of the settle this PR caused; absent if it caused none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caused_settle_at: Option<i64>,
}

impl Default for ThreadRecord {
    fn default() -> Self {
        Self {
            id: String::new(),
            space_id: String::new(),
            title: String::new(),
            title_source: default_auto(),
            _last_seen_tab_name: String::new(),
            jsonl_title: String::new(),
            jsonl_title_checked_at: 0,
            session_discovery_checked_at: 0,
            created_at: 0,
            updated_at: 0,
            last_activity_at: 0,
            last_status: default_idle(),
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
            seen_turn: 0,
            last_turn: 0,
            turn_starts: 0,
            unread: false,
            unloaded: false,
            unloaded_at: None,
            dormant_pane_synced: true,
            pending_close_panes: Vec::new(),
            snapshot: None,
            shelf: None,
            settled_active_anchor: None,
            status_kind: None,
            status_msg: None,
            status_progress: None,
            last_known_agent: None,
            live_agent: None,
            live_session_id: None,
            live_session_file: None,
            agent_started_at_ms: None,
            revision: 0,
            tracked_prs: None,
        }
    }
}

fn default_auto() -> String {
    "auto".to_string()
}

fn default_idle() -> String {
    "idle".to_string()
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GitInfoRecord {
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canonical_cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine: Option<String>,
    pub checked_at: i64,
    pub is_git: bool,
    pub root: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub common_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    pub is_worktree: bool,
    pub dirty: bool,
    pub ahead_count: i64,
    #[serde(default)]
    pub ahead_known: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub repo_identity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_forge: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_slug: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_branch: Option<String>,
}

impl GitInfoRecord {
    pub fn semantic_eq(&self, other: &Self) -> bool {
        self.cwd == other.cwd
            && self.canonical_cwd == other.canonical_cwd
            && self.machine == other.machine
            && self.is_git == other.is_git
            && self.root == other.root
            && self.common_dir == other.common_dir
            && self.branch == other.branch
            && self.is_worktree == other.is_worktree
            && self.dirty == other.dirty
            && self.ahead_count == other.ahead_count
            && self.ahead_known == other.ahead_known
            && self.repo_identity == other.repo_identity
            && self.remote_url == other.remote_url
            && self.remote_forge == other.remote_forge
            && self.remote_slug == other.remote_slug
            && self.default_branch == other.default_branch
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PrInfoRecord {
    pub root: String,
    pub branch: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine: Option<String>,
    pub checked_at: i64,
    pub none: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub number: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_draft: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_ref_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_ref_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub additions: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deletions: Option<i64>,
}

impl PrInfoRecord {
    pub fn semantic_eq(&self, other: &Self) -> bool {
        self.root == other.root
            && self.branch == other.branch
            && self.machine == other.machine
            && self.none == other.none
            && self.number == other.number
            && self.title == other.title
            && self.url == other.url
            && self.state == other.state
            && self.is_draft == other.is_draft
            && self.head_ref_name == other.head_ref_name
            && self.base_ref_name == other.base_ref_name
            && self.additions == other.additions
            && self.deletions == other.deletions
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct PeerStatusInfo {
    pub core_id: String,
    pub name: String,
    pub target: String,
    pub via: bool,
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub daemon_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub protocol_version: Option<u32>,
    #[serde(default)]
    pub protocol_mismatch: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(default)]
    pub head_seq: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct MachineStateSnapshot {
    pub core_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine: Option<String>,
    pub head_seq: i64,
    pub projects: BTreeMap<String, ProjectRecord>,
    pub threads: BTreeMap<String, ThreadRecord>,
    pub settings: Value,
    #[serde(default)]
    pub settings_overrides: Map<String, Value>,
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    pub fleet_settings: Map<String, Value>,
    pub git_cache: BTreeMap<String, GitInfoRecord>,
    pub pr_cache: BTreeMap<String, PrInfoRecord>,
    pub machines: Vec<Value>,
    pub cleanup: Value,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deleted_tabs: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deleted_projects: Vec<String>,
    #[serde(
        default,
        skip_serializing_if = "BTreeMap::is_empty",
        rename = "liveViews"
    )]
    pub live_views: BTreeMap<String, EffectiveThreadView>,
    /// A peer snapshot's sequence history as named by the hub (`peer_history_token`). Seqs
    /// compare only within one history. Absent for the hub's own store.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct EventLogEntry {
    pub seq: i64,
    pub kind: String,
    pub entity_id: String,
    pub payload: Value,
    pub created_at: i64,
}

#[cfg_attr(not(test), allow(dead_code))]
#[derive(Clone, Debug)]
pub enum SyncSinceOutcome {
    Delta {
        head_seq: i64,
        events: Vec<EventLogEntry>,
    },
    FullSnapshotRequired {
        snapshot: Box<MachineStateSnapshot>,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub enum DomainRequest {
    ProtocolDescribe,
    StateSnapshot {
        target: TargetSpec,
    },
    SyncSince {
        target: TargetSpec,
        after_seq: i64,
    },
    ThreadPin {
        target: TargetSpec,
        tab_id: String,
        pinned: bool,
        #[serde(default)]
        resume_if_unloaded: Option<bool>,
    },
    ThreadSettle {
        target: TargetSpec,
        tab_id: String,
        settled: bool,
        reason: Option<String>,
        #[serde(default)]
        resume_if_unloaded: Option<bool>,
        #[serde(default)]
        cascade: Option<String>,
    },
    ThreadKillChild {
        target: TargetSpec,
        tab_id: String,
        address: String,
    },
    ThreadDetachChild {
        target: TargetSpec,
        tab_id: String,
        address: String,
        #[serde(default)]
        space_id: Option<String>,
    },
    ThreadReattachChild {
        target: TargetSpec,
        tab_id: String,
    },
    ThreadSnooze {
        target: TargetSpec,
        tab_id: String,
        until_ms: i64,
        #[serde(default)]
        resume_if_unloaded: Option<bool>,
    },
    ThreadWake {
        target: TargetSpec,
        tab_id: String,
        #[serde(default)]
        resume_if_unloaded: Option<bool>,
    },
    ThreadDismissWoke {
        target: TargetSpec,
        tab_id: String,
    },
    ThreadMarkUnread {
        target: TargetSpec,
        tab_id: String,
        unread: bool,
    },
    ThreadMarkSeen {
        target: TargetSpec,
        tab_id: String,
        seen_turn: i64,
    },
    ThreadRename {
        target: TargetSpec,
        tab_id: String,
        title: Option<String>,
    },
    ThreadArchive {
        target: TargetSpec,
        tab_id: String,
        archived: bool,
        #[serde(default)]
        resume_if_unloaded: Option<bool>,
    },
    ThreadDelete {
        target: TargetSpec,
        tab_id: String,
    },
    ThreadUnload {
        target: TargetSpec,
        tab_id: String,
        force: bool,
    },
    ThreadAckDormantPane {
        target: TargetSpec,
        tab_id: String,
    },
    ThreadResume {
        target: TargetSpec,
        tab_id: String,
        #[serde(default)]
        unsettle: bool,
        #[serde(default)]
        unarchive: bool,
        #[serde(default)]
        wake: bool,
        #[serde(default)]
        pin: bool,
        fallback_snapshot: Option<Value>,
    },
    ProjectUpsert {
        target: TargetSpec,
        folder: String,
        name: Option<String>,
        custom_name: Option<bool>,
        color: Option<String>,
        custom_color: Option<bool>,
        allow_home_git: bool,
    },
    ProjectRename {
        target: TargetSpec,
        key: String,
        name: String,
    },
    ProjectSetColor {
        target: TargetSpec,
        key: String,
        color: Option<String>,
    },
    ProjectSetIcon {
        target: TargetSpec,
        key: String,
        icon: Option<String>,
    },
    ProjectReadFavicon {
        target: TargetSpec,
        rel_path: String,
    },
    ProjectSyncFavicon {
        target: TargetSpec,
        machine: String,
        rel_path: String,
    },
    ProjectReorder {
        target: TargetSpec,
        order: Vec<String>,
    },
    ProjectRemove {
        target: TargetSpec,
        key: String,
    },
    SettingsUpdate {
        target: TargetSpec,
        patch: Map<String, Value>,
        scope: Option<String>,
    },
    SettingsResetMachine {
        target: TargetSpec,
        key: Option<String>,
        scope: Option<String>,
    },
    SettingsSyncFleet {
        target: TargetSpec,
        entries: BTreeMap<String, FleetSettingEntry>,
    },
    FsDirs {
        target: TargetSpec,
        path: String,
        show_hidden: bool,
        offset: usize,
        limit: usize,
        query: String,
        prefetch_children: bool,
        fallback_to_home: bool,
    },
    FsFiles {
        target: TargetSpec,
        path: String,
        offset: usize,
        limit: usize,
        query: String,
    },
    FsRepos {
        target: TargetSpec,
        limit: usize,
        root_specs: Vec<String>,
    },
    FsStat {
        target: TargetSpec,
        path: String,
    },
    FsClone {
        target: TargetSpec,
        url: String,
        dest_folder: String,
    },
    FsDiff {
        target: TargetSpec,
        cwd: String,
    },
    FsRead {
        target: TargetSpec,
        path: String,
        max_bytes: Option<usize>,
    },
    FsBranches {
        target: TargetSpec,
        folder: String,
    },
    EnvProbeAgents {
        target: TargetSpec,
    },
    WorkspacePrepareThread {
        target: TargetSpec,
        folder: String,
        worktree_mode: Option<String>,
        branch_name: Option<String>,
        base_ref: Option<String>,
        is_scratch: bool,
        agent: Option<String>,
        name: Option<String>,
        prompt_text: Option<String>,
    },
    GitFetch {
        target: TargetSpec,
        folder: String,
    },
    GitRefresh {
        target: TargetSpec,
        folders: Vec<String>,
        force: bool,
    },
    PrList {
        target: TargetSpec,
        folders: Vec<String>,
    },
    CleanupRun {
        target: TargetSpec,
        force: bool,
    },
    PeerRefresh,
    #[cfg(any(debug_assertions, feature = "ui-bridge"))]
    UiInstances,
    #[cfg(any(debug_assertions, feature = "ui-bridge"))]
    UiSnapshot {
        params: Value,
    },
    #[cfg(any(debug_assertions, feature = "ui-bridge"))]
    UiQuery {
        params: Value,
    },
    #[cfg(any(debug_assertions, feature = "ui-bridge"))]
    UiAct {
        params: Value,
    },
    #[cfg(any(debug_assertions, feature = "ui-bridge"))]
    UiWaitSettle {
        params: Value,
    },
    #[cfg(any(debug_assertions, feature = "ui-bridge"))]
    UiEvents {
        since_seq: Option<u64>,
        limit: Option<usize>,
    },
}

impl DomainRequest {
    pub fn target(&self) -> Option<&TargetSpec> {
        match self {
            Self::ProtocolDescribe | Self::PeerRefresh | Self::ProjectSyncFavicon { .. } => None,
            #[cfg(any(debug_assertions, feature = "ui-bridge"))]
            Self::UiInstances
            | Self::UiSnapshot { .. }
            | Self::UiQuery { .. }
            | Self::UiAct { .. }
            | Self::UiWaitSettle { .. }
            | Self::UiEvents { .. } => None,
            Self::StateSnapshot { target }
            | Self::SyncSince { target, .. }
            | Self::ThreadPin { target, .. }
            | Self::ThreadSettle { target, .. }
            | Self::ThreadKillChild { target, .. }
            | Self::ThreadDetachChild { target, .. }
            | Self::ThreadReattachChild { target, .. }
            | Self::ThreadSnooze { target, .. }
            | Self::ThreadWake { target, .. }
            | Self::ThreadDismissWoke { target, .. }
            | Self::ThreadMarkUnread { target, .. }
            | Self::ThreadMarkSeen { target, .. }
            | Self::ThreadRename { target, .. }
            | Self::ThreadArchive { target, .. }
            | Self::ThreadDelete { target, .. }
            | Self::ThreadUnload { target, .. }
            | Self::ThreadAckDormantPane { target, .. }
            | Self::ThreadResume { target, .. }
            | Self::ProjectUpsert { target, .. }
            | Self::ProjectRename { target, .. }
            | Self::ProjectSetColor { target, .. }
            | Self::ProjectSetIcon { target, .. }
            | Self::ProjectReadFavicon { target, .. }
            | Self::ProjectReorder { target, .. }
            | Self::ProjectRemove { target, .. }
            | Self::SettingsUpdate { target, .. }
            | Self::SettingsResetMachine { target, .. }
            | Self::SettingsSyncFleet { target, .. }
            | Self::FsDirs { target, .. }
            | Self::FsFiles { target, .. }
            | Self::FsRepos { target, .. }
            | Self::FsStat { target, .. }
            | Self::FsClone { target, .. }
            | Self::FsDiff { target, .. }
            | Self::FsRead { target, .. }
            | Self::FsBranches { target, .. }
            | Self::EnvProbeAgents { target }
            | Self::WorkspacePrepareThread { target, .. }
            | Self::GitFetch { target, .. }
            | Self::GitRefresh { target, .. }
            | Self::PrList { target, .. }
            | Self::CleanupRun { target, .. } => Some(target),
        }
    }

    pub fn method_name(&self) -> &'static str {
        match self {
            Self::ProtocolDescribe => "protocol.describe",
            Self::StateSnapshot { .. } => "state.snapshot",
            Self::SyncSince { .. } => "sync.since",
            Self::ThreadPin { .. } => "thread.pin",
            Self::ThreadSettle { .. } => "thread.settle",
            Self::ThreadKillChild { .. } => "thread.kill_child",
            Self::ThreadDetachChild { .. } => "thread.detach_child",
            Self::ThreadReattachChild { .. } => "thread.reattach_child",
            Self::ThreadSnooze { .. } => "thread.snooze",
            Self::ThreadWake { .. } => "thread.wake",
            Self::ThreadDismissWoke { .. } => "thread.dismiss_woke",
            Self::ThreadMarkUnread { .. } => "thread.mark_unread",
            Self::ThreadMarkSeen { .. } => "thread.mark_seen",
            Self::ThreadRename { .. } => "thread.rename",
            Self::ThreadArchive { .. } => "thread.archive",
            Self::ThreadDelete { .. } => "thread.delete",
            Self::ThreadUnload { .. } => "thread.unload",
            Self::ThreadAckDormantPane { .. } => "thread.ack_dormant_pane",
            Self::ThreadResume { .. } => "thread.resume",
            Self::ProjectUpsert { .. } => "project.upsert",
            Self::ProjectRename { .. } => "project.rename",
            Self::ProjectSetColor { .. } => "project.set_color",
            Self::ProjectSetIcon { .. } => "project.set_icon",
            Self::ProjectReadFavicon { .. } => "project.read_favicon",
            Self::ProjectSyncFavicon { .. } => "project.sync_favicon",
            Self::ProjectReorder { .. } => "project.reorder",
            Self::ProjectRemove { .. } => "project.remove",
            Self::SettingsUpdate { .. } => "settings.update",
            Self::SettingsResetMachine { .. } => "settings.reset_machine",
            Self::SettingsSyncFleet { .. } => "settings.sync_fleet",
            Self::FsDirs { .. } => "fs.dirs",
            Self::FsFiles { .. } => "fs.files",
            Self::FsRepos { .. } => "fs.repos",
            Self::FsStat { .. } => "fs.stat",
            Self::FsClone { .. } => "fs.clone",
            Self::FsDiff { .. } => "fs.diff",
            Self::FsRead { .. } => "fs.read",
            Self::FsBranches { .. } => "fs.branches",
            Self::EnvProbeAgents { .. } => "env.probe_agents",
            Self::WorkspacePrepareThread { .. } => "workspace.prepare_thread",
            Self::GitFetch { .. } => "git.fetch",
            Self::GitRefresh { .. } => "git.refresh",
            Self::PrList { .. } => "pr.list",
            Self::CleanupRun { .. } => "cleanup.run",
            Self::PeerRefresh => "peer.refresh",
            #[cfg(any(debug_assertions, feature = "ui-bridge"))]
            Self::UiInstances => "ui.instances",
            #[cfg(any(debug_assertions, feature = "ui-bridge"))]
            Self::UiSnapshot { .. } => "ui.snapshot",
            #[cfg(any(debug_assertions, feature = "ui-bridge"))]
            Self::UiQuery { .. } => "ui.query",
            #[cfg(any(debug_assertions, feature = "ui-bridge"))]
            Self::UiAct { .. } => "ui.act",
            #[cfg(any(debug_assertions, feature = "ui-bridge"))]
            Self::UiWaitSettle { .. } => "ui.wait_settle",
            #[cfg(any(debug_assertions, feature = "ui-bridge"))]
            Self::UiEvents { .. } => "ui.events",
        }
    }

    /// Returns a concurrency-serialization key for mutating RPCs (`None` for parallel read/IO RPCs).
    /// Mutating requests sharing a `(connection, scope)` run in strict FIFO order without head-of-line
    /// blocking unrelated threads, read RPCs, or local clicks behind slow remote/worktree operations.
    pub fn mutation_scope(&self) -> Option<String> {
        let target_scope = self.target().and_then(|t| {
            t.machine
                .as_deref()
                .or(t.target_core.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty() && *s != "local" && *s != "all")
        });
        match self {
            Self::ThreadPin { tab_id, .. }
            | Self::ThreadSettle { tab_id, .. }
            | Self::ThreadKillChild { tab_id, .. }
            | Self::ThreadDetachChild { tab_id, .. }
            | Self::ThreadReattachChild { tab_id, .. }
            | Self::ThreadSnooze { tab_id, .. }
            | Self::ThreadWake { tab_id, .. }
            | Self::ThreadDismissWoke { tab_id, .. }
            | Self::ThreadMarkUnread { tab_id, .. }
            | Self::ThreadMarkSeen { tab_id, .. }
            | Self::ThreadRename { tab_id, .. }
            | Self::ThreadArchive { tab_id, .. }
            | Self::ThreadDelete { tab_id, .. }
            | Self::ThreadUnload { tab_id, .. }
            | Self::ThreadAckDormantPane { tab_id, .. }
            | Self::ThreadResume { tab_id, .. } => {
                let (effective_target, raw_tab) =
                    if let Some((alias, rest)) = tab_id.split_once('/') {
                        (target_scope.unwrap_or(alias), rest)
                    } else {
                        (target_scope.unwrap_or("local"), tab_id.as_str())
                    };
                Some(format!("{}::thread::{}", effective_target, raw_tab))
            }
            Self::ProjectRename { key, .. }
            | Self::ProjectSetColor { key, .. }
            | Self::ProjectSetIcon { key, .. }
            | Self::ProjectRemove { key, .. } => {
                let effective_target = target_scope
                    .or_else(|| {
                        key.split_once("::")
                            .map(|(prefix, _)| prefix.trim())
                            .filter(|s| !s.is_empty() && *s != "local" && *s != "all")
                    })
                    .unwrap_or("local");
                Some(format!("{}::machine_meta", effective_target))
            }
            Self::SettingsResetMachine { key: Some(key), .. } => {
                let effective_target = target_scope
                    .or_else(|| {
                        key.split_once("::")
                            .map(|(prefix, _)| prefix.trim())
                            .filter(|s| !s.is_empty() && *s != "local" && *s != "all")
                    })
                    .unwrap_or("local");
                Some(format!("{}::machine_meta", effective_target))
            }
            Self::ProjectUpsert { .. }
            | Self::ProjectReorder { .. }
            | Self::SettingsUpdate { .. }
            | Self::SettingsResetMachine { key: None, .. }
            | Self::SettingsSyncFleet { .. }
            | Self::CleanupRun { .. } => {
                Some(format!("{}::machine_meta", target_scope.unwrap_or("local")))
            }
            Self::ProtocolDescribe
            | Self::StateSnapshot { .. }
            | Self::SyncSince { .. }
            | Self::FsDirs { .. }
            | Self::FsFiles { .. }
            | Self::FsRepos { .. }
            | Self::FsStat { .. }
            | Self::FsClone { .. }
            | Self::FsDiff { .. }
            | Self::FsRead { .. }
            | Self::FsBranches { .. }
            | Self::EnvProbeAgents { .. }
            | Self::WorkspacePrepareThread { .. }
            | Self::GitFetch { .. }
            | Self::GitRefresh { .. }
            | Self::PrList { .. }
            | Self::ProjectReadFavicon { .. }
            | Self::ProjectSyncFavicon { .. }
            | Self::PeerRefresh => None,
            #[cfg(any(debug_assertions, feature = "ui-bridge"))]
            Self::UiInstances
            | Self::UiSnapshot { .. }
            | Self::UiQuery { .. }
            | Self::UiWaitSettle { .. }
            | Self::UiEvents { .. } => None,
            #[cfg(any(debug_assertions, feature = "ui-bridge"))]
            Self::UiAct { .. } => Some("ui-act".to_string()),
        }
    }

    /// Rewrites all hub-prefixed tab IDs and project keys (`<alias>/...` and `<alias>::...`) into
    /// peer-local namespace (`...` and `local::...`) and clears `target` prior to forwarding.
    pub fn strip_peer_alias(&mut self, alias: &str) {
        let tab_prefix = format!("{}/", alias);
        let proj_prefix = format!("{}::", alias);
        let strip_tab = |id: &mut String| {
            if let Some(rest) = id.strip_prefix(&tab_prefix) {
                *id = rest.to_string();
            }
        };
        let rewrite_proj = |key: &mut String| {
            if let Some(rest) = key.strip_prefix(&proj_prefix) {
                *key = format!("local::{}", rest);
            }
        };
        match self {
            Self::StateSnapshot { target }
            | Self::SyncSince { target, .. }
            | Self::SettingsResetMachine { target, .. }
            | Self::SettingsSyncFleet { target, .. }
            | Self::FsDirs { target, .. }
            | Self::FsFiles { target, .. }
            | Self::FsRepos { target, .. }
            | Self::FsStat { target, .. }
            | Self::FsClone { target, .. }
            | Self::FsDiff { target, .. }
            | Self::FsRead { target, .. }
            | Self::FsBranches { target, .. }
            | Self::EnvProbeAgents { target }
            | Self::WorkspacePrepareThread { target, .. }
            | Self::GitFetch { target, .. }
            | Self::GitRefresh { target, .. }
            | Self::PrList { target, .. }
            | Self::CleanupRun { target, .. }
            | Self::ProjectReadFavicon { target, .. }
            | Self::ProjectSyncFavicon { target, .. }
            | Self::ProjectUpsert { target, .. } => {
                *target = TargetSpec::default();
            }
            Self::ThreadPin { target, tab_id, .. }
            | Self::ThreadSettle { target, tab_id, .. }
            | Self::ThreadKillChild { target, tab_id, .. }
            | Self::ThreadDetachChild { target, tab_id, .. }
            | Self::ThreadReattachChild { target, tab_id }
            | Self::ThreadSnooze { target, tab_id, .. }
            | Self::ThreadWake { target, tab_id, .. }
            | Self::ThreadDismissWoke { target, tab_id }
            | Self::ThreadMarkUnread { target, tab_id, .. }
            | Self::ThreadMarkSeen { target, tab_id, .. }
            | Self::ThreadRename { target, tab_id, .. }
            | Self::ThreadArchive { target, tab_id, .. }
            | Self::ThreadDelete { target, tab_id }
            | Self::ThreadUnload { target, tab_id, .. }
            | Self::ThreadAckDormantPane { target, tab_id } => {
                *target = TargetSpec::default();
                strip_tab(tab_id);
            }
            Self::ThreadResume {
                target,
                tab_id,
                fallback_snapshot,
                ..
            } => {
                *target = TargetSpec::default();
                strip_tab(tab_id);
                if let Some(Value::Object(ref mut obj)) = fallback_snapshot {
                    for k in ["tabId", "tab_id"] {
                        if let Some(s) = obj.get(k).and_then(|v| v.as_str()).map(str::to_string) {
                            if let Some(rest) = s.strip_prefix(&tab_prefix) {
                                obj.insert(k.to_string(), Value::String(rest.to_string()));
                            }
                        }
                    }
                    if obj.get("machine").and_then(|v| v.as_str()) == Some(alias) {
                        obj.remove("machine");
                    }
                }
            }
            Self::ProjectRename { target, key, .. }
            | Self::ProjectSetColor { target, key, .. }
            | Self::ProjectSetIcon { target, key, .. }
            | Self::ProjectRemove { target, key } => {
                *target = TargetSpec::default();
                rewrite_proj(key);
            }
            Self::ProjectReorder { target, order } => {
                *target = TargetSpec::default();
                for entry in order.iter_mut() {
                    rewrite_proj(entry);
                }
            }
            Self::SettingsUpdate { target, patch, .. } => {
                *target = TargetSpec::default();
                if let Some(Value::Array(ref mut arr)) = patch.get_mut("projectOrder") {
                    for item in arr.iter_mut() {
                        if let Some(s) = item.as_str().map(str::to_string) {
                            if let Some(rest) = s.strip_prefix(&proj_prefix) {
                                *item = Value::String(format!("local::{}", rest));
                            }
                        }
                    }
                }
                for &key in PROJECT_OVERRIDE_MAP_KEYS {
                    if let Some(Value::Object(ov)) = patch.get_mut(key) {
                        let old_map = std::mem::take(ov);
                        for (mut k, v) in old_map {
                            rewrite_proj(&mut k);
                            ov.insert(k, v);
                        }
                    }
                }
            }
            Self::ProtocolDescribe | Self::PeerRefresh => {}
            #[cfg(any(debug_assertions, feature = "ui-bridge"))]
            Self::UiInstances
            | Self::UiSnapshot { .. }
            | Self::UiQuery { .. }
            | Self::UiAct { .. }
            | Self::UiWaitSettle { .. }
            | Self::UiEvents { .. } => {}
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "event", content = "data")]
pub enum DomainEvent {
    #[serde(rename = "state.patch")]
    StatePatch {
        core_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        machine: Option<String>,
        seq: i64,
        kind: String,
        entity_id: String,
        payload: Value,
    },
    #[serde(rename = "state.snapshot")]
    StateSnapshot {
        core_id: String,
        snapshot: Box<MachineStateSnapshot>,
    },
    #[serde(rename = "peer.status")]
    PeerStatusChanged(PeerStatusInfo),
    #[serde(rename = "git_pr.updated")]
    GitPrUpdated {
        core_id: String,
        git_count: usize,
        pr_count: usize,
    },
    #[serde(rename = "cleanup.status")]
    CleanupStatus { core_id: String, cleanup: Value },
    #[serde(rename = "machines.updated")]
    MachinesUpdated {
        core_id: String,
        machines: Vec<Value>,
    },
    #[serde(rename = "doc.synced")]
    DocSynced {
        core_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        machine: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        version: Option<u64>,
    },
    #[serde(rename = "core.disconnected")]
    CoreDisconnected { core_id: String, reason: String },
    #[serde(rename = "sync.reset_required")]
    SyncResetRequired { core_id: String, reason: String },
    #[serde(rename = "live.updated")]
    LiveUpdated {
        core_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        machine: Option<String>,
        threads: BTreeMap<String, EffectiveThreadView>,
    },
}

impl DomainEvent {
    pub fn event_name(&self) -> &'static str {
        match self {
            Self::StatePatch { .. } => "state.patch",
            Self::StateSnapshot { .. } => "state.snapshot",
            Self::PeerStatusChanged(_) => "peer.status",
            Self::GitPrUpdated { .. } => "git_pr.updated",
            Self::CleanupStatus { .. } => "cleanup.status",
            Self::MachinesUpdated { .. } => "machines.updated",
            Self::DocSynced { .. } => "doc.synced",
            Self::CoreDisconnected { .. } => "core.disconnected",
            Self::SyncResetRequired { .. } => "sync.reset_required",
            Self::LiveUpdated { .. } => "live.updated",
        }
    }

    pub fn core_id(&self) -> &str {
        match self {
            Self::StatePatch { core_id, .. }
            | Self::StateSnapshot { core_id, .. }
            | Self::GitPrUpdated { core_id, .. }
            | Self::CleanupStatus { core_id, .. }
            | Self::MachinesUpdated { core_id, .. }
            | Self::DocSynced { core_id, .. }
            | Self::CoreDisconnected { core_id, .. }
            | Self::SyncResetRequired { core_id, .. }
            | Self::LiveUpdated { core_id, .. } => core_id,
            Self::PeerStatusChanged(p) => &p.core_id,
        }
    }

    pub fn seq(&self) -> Option<i64> {
        match self {
            Self::StatePatch { seq, .. } => Some(*seq),
            Self::StateSnapshot { snapshot, .. } => Some(snapshot.head_seq),
            _ => None,
        }
    }

    pub fn serialize_wire_data<S: serde::Serializer>(
        &self,
        serializer: S,
    ) -> Result<S::Ok, S::Error> {
        match self {
            Self::StatePatch {
                core_id,
                machine,
                seq,
                kind,
                entity_id,
                payload,
            } => {
                #[derive(Serialize)]
                struct Ref<'a> {
                    core_id: &'a str,
                    #[serde(skip_serializing_if = "Option::is_none")]
                    machine: Option<&'a str>,
                    seq: i64,
                    kind: &'a str,
                    entity_id: &'a str,
                    payload: &'a Value,
                }
                Ref {
                    core_id,
                    machine: machine.as_deref(),
                    seq: *seq,
                    kind,
                    entity_id,
                    payload,
                }
                .serialize(serializer)
            }
            Self::StateSnapshot { core_id, snapshot } => {
                #[derive(Serialize)]
                struct Ref<'a> {
                    core_id: &'a str,
                    snapshot: &'a MachineStateSnapshot,
                }
                Ref { core_id, snapshot }.serialize(serializer)
            }
            Self::PeerStatusChanged(peer) => peer.serialize(serializer),
            Self::GitPrUpdated {
                core_id,
                git_count,
                pr_count,
            } => {
                #[derive(Serialize)]
                struct Ref<'a> {
                    core_id: &'a str,
                    git_count: usize,
                    pr_count: usize,
                }
                Ref {
                    core_id,
                    git_count: *git_count,
                    pr_count: *pr_count,
                }
                .serialize(serializer)
            }
            Self::CleanupStatus { core_id, cleanup } => {
                #[derive(Serialize)]
                struct Ref<'a> {
                    core_id: &'a str,
                    cleanup: &'a Value,
                }
                Ref { core_id, cleanup }.serialize(serializer)
            }
            Self::MachinesUpdated { core_id, machines } => {
                #[derive(Serialize)]
                struct Ref<'a> {
                    core_id: &'a str,
                    machines: &'a [Value],
                }
                Ref { core_id, machines }.serialize(serializer)
            }
            Self::DocSynced {
                core_id,
                machine,
                version,
            } => {
                #[derive(Serialize)]
                struct Ref<'a> {
                    core_id: &'a str,
                    #[serde(skip_serializing_if = "Option::is_none")]
                    machine: Option<&'a str>,
                    #[serde(skip_serializing_if = "Option::is_none")]
                    version: Option<u64>,
                }
                Ref {
                    core_id,
                    machine: machine.as_deref(),
                    version: *version,
                }
                .serialize(serializer)
            }
            Self::CoreDisconnected { core_id, reason } => {
                #[derive(Serialize)]
                struct Ref<'a> {
                    core_id: &'a str,
                    reason: &'a str,
                }
                Ref { core_id, reason }.serialize(serializer)
            }
            Self::SyncResetRequired { core_id, reason } => {
                #[derive(Serialize)]
                struct Ref<'a> {
                    core_id: &'a str,
                    reason: &'a str,
                }
                Ref { core_id, reason }.serialize(serializer)
            }
            Self::LiveUpdated {
                core_id,
                machine,
                threads,
            } => {
                #[derive(Serialize)]
                struct Ref<'a> {
                    core_id: &'a str,
                    #[serde(skip_serializing_if = "Option::is_none")]
                    machine: Option<&'a str>,
                    threads: &'a BTreeMap<String, EffectiveThreadView>,
                }
                Ref {
                    core_id,
                    machine: machine.as_deref(),
                    threads,
                }
                .serialize(serializer)
            }
        }
    }
}
