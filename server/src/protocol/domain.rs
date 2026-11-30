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

impl TargetSpec {
    pub fn is_explicit_remote(&self, local_core_id: &str) -> bool {
        if let Some(ref cid) = self.target_core {
            let trimmed = cid.trim();
            if !trimmed.is_empty()
                && trimmed != "local"
                && trimmed != "all"
                && trimmed != local_core_id
            {
                return true;
            }
        }
        if let Some(ref m) = self.machine {
            let trimmed = m.trim();
            if !trimmed.is_empty() && trimmed != "local" && trimmed != "all" {
                return true;
            }
        }
        false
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

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ThreadSnapshot {
    pub tab_id: String,
    pub agent: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine: Option<String>,
    #[serde(default)]
    pub session_id: String,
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

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GitInfoRecord {
    pub cwd: String,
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
}

impl GitInfoRecord {
    pub fn semantic_eq(&self, other: &Self) -> bool {
        self.cwd == other.cwd
            && self.machine == other.machine
            && self.is_git == other.is_git
            && self.root == other.root
            && self.common_dir == other.common_dir
            && self.branch == other.branch
            && self.is_worktree == other.is_worktree
            && self.dirty == other.dirty
            && self.ahead_count == other.ahead_count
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

#[derive(Clone, Debug, Serialize, Deserialize)]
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
    pub git_cache: BTreeMap<String, GitInfoRecord>,
    pub pr_cache: BTreeMap<String, PrInfoRecord>,
    pub machines: Vec<Value>,
    pub cleanup: Value,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub deleted_tabs: Vec<String>,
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

#[derive(Clone, Debug)]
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
    },
    ThreadSettle {
        target: TargetSpec,
        tab_id: String,
        settled: bool,
        reason: Option<String>,
    },
    ThreadSnooze {
        target: TargetSpec,
        tab_id: String,
        until_ms: i64,
    },
    ThreadWake {
        target: TargetSpec,
        tab_id: String,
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
    },
    SettingsResetMachine {
        target: TargetSpec,
        key: Option<String>,
    },
    FsDirs {
        target: TargetSpec,
        path: String,
        show_hidden: bool,
        offset: usize,
        limit: usize,
        query: String,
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
    EnvProbeAgents {
        target: TargetSpec,
    },
    WorkspacePrepareThread {
        target: TargetSpec,
        folder: String,
        worktree_mode: Option<String>,
        branch_name: Option<String>,
        is_scratch: bool,
        agent: Option<String>,
        name: Option<String>,
        prompt_text: Option<String>,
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
}

impl DomainRequest {
    pub fn target(&self) -> Option<&TargetSpec> {
        match self {
            Self::ProtocolDescribe | Self::PeerRefresh => None,
            Self::StateSnapshot { target }
            | Self::SyncSince { target, .. }
            | Self::ThreadPin { target, .. }
            | Self::ThreadSettle { target, .. }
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
            | Self::ProjectReorder { target, .. }
            | Self::ProjectRemove { target, .. }
            | Self::SettingsUpdate { target, .. }
            | Self::SettingsResetMachine { target, .. }
            | Self::FsDirs { target, .. }
            | Self::FsFiles { target, .. }
            | Self::FsRepos { target, .. }
            | Self::FsStat { target, .. }
            | Self::FsClone { target, .. }
            | Self::FsDiff { target, .. }
            | Self::FsRead { target, .. }
            | Self::EnvProbeAgents { target }
            | Self::WorkspacePrepareThread { target, .. }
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
            Self::ProjectReorder { .. } => "project.reorder",
            Self::ProjectRemove { .. } => "project.remove",
            Self::SettingsUpdate { .. } => "settings.update",
            Self::SettingsResetMachine { .. } => "settings.reset_machine",
            Self::FsDirs { .. } => "fs.dirs",
            Self::FsFiles { .. } => "fs.files",
            Self::FsRepos { .. } => "fs.repos",
            Self::FsStat { .. } => "fs.stat",
            Self::FsClone { .. } => "fs.clone",
            Self::FsDiff { .. } => "fs.diff",
            Self::FsRead { .. } => "fs.read",
            Self::EnvProbeAgents { .. } => "env.probe_agents",
            Self::WorkspacePrepareThread { .. } => "workspace.prepare_thread",
            Self::GitRefresh { .. } => "git.refresh",
            Self::PrList { .. } => "pr.list",
            Self::CleanupRun { .. } => "cleanup.run",
            Self::PeerRefresh => "peer.refresh",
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
        snapshot: MachineStateSnapshot,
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
    #[serde(rename = "core.disconnected")]
    CoreDisconnected { core_id: String, reason: String },
}

impl DomainEvent {
    pub fn event_name(&self) -> &'static str {
        match self {
            Self::StatePatch { .. } => "state.patch",
            Self::StateSnapshot { .. } => "state.snapshot",
            Self::PeerStatusChanged(_) => "peer.status",
            Self::GitPrUpdated { .. } => "git_pr.updated",
            Self::CleanupStatus { .. } => "cleanup.status",
            Self::CoreDisconnected { .. } => "core.disconnected",
        }
    }

    pub fn core_id(&self) -> &str {
        match self {
            Self::StatePatch { core_id, .. }
            | Self::StateSnapshot { core_id, .. }
            | Self::GitPrUpdated { core_id, .. }
            | Self::CleanupStatus { core_id, .. }
            | Self::CoreDisconnected { core_id, .. } => core_id,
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
}
