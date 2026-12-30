use crate::domain::settings::{FleetSettingEntry, PROJECT_OVERRIDE_MAP_KEYS};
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

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SecondaryPaneSnapshot {
    pub agent: String,
    #[serde(default)]
    pub transcript_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_transcript_id: Option<String>,
    #[serde(default)]
    pub transcript_file: String,
    #[serde(default)]
    pub transcript_file_exists: bool,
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
pub struct SessionSnapshot {
    pub tab_id: String,
    pub agent: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine: Option<String>,
    #[serde(default)]
    pub transcript_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_transcript_id: Option<String>,
    #[serde(default)]
    pub transcript_file: String,
    #[serde(default)]
    pub transcript_file_exists: bool,
    #[serde(default)]
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default)]
    pub is_scratch: bool,
    #[serde(default)]
    pub title: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub preview_lines: Vec<String>,
    #[serde(default)]
    pub captured_at: i64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub secondary_panes: Vec<SecondaryPaneSnapshot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane_layout: Option<PaneLayoutNode>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChildAgentView {
    pub address: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent: Option<String>,
    pub root_tab_id: String,
    pub name: String,
    pub agent: String,
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    /// The machine that runs the child when it is not the thread's, as the thread's Core names it.
    /// A daemon that relays a peer's view fills in its own name for the peer on the other children.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine: Option<String>,
    /// The core id of a machine other than the thread's. Names differ between Cores; this does not.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub core_id: Option<String>,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_msg: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_progress: Option<u8>,
    pub term_state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub working_since: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub changed_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_ms: Option<i64>,
    pub is_cross_project: bool,
    pub is_cross_worktree: bool,
    pub is_detached: bool,
    pub depth: usize,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChildrenRollup {
    pub total: usize,
    pub working: usize,
    pub attention: usize,
    pub failed: usize,
    pub done: usize,
    pub idle: usize,
    pub highest_status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub highest_status_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub highest_status_msg: Option<String>,
    pub has_active: bool,
    pub has_cross_project: bool,
    pub items: Vec<ChildAgentView>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionGuards {
    pub can_archive: bool,
    pub can_auto_unload: bool,
    pub can_auto_settle: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archive_blocked_reason: Option<String>,
    pub settle_needs_cascade_confirm: bool,
    pub active_child_count: usize,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WakeOrigin {
    TimerExpired {
        #[serde(rename = "snoozedAt")]
        snoozed_at: i64,
        #[serde(rename = "untilMs")]
        until_ms: i64,
    },
    Escalated {
        trigger: String,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WakeSignalView {
    pub seq: u64,
    pub origin: WakeOrigin,
    pub woke_at_ms: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionAttention {
    pub kind: String,
    pub source: String,
    pub urgency_rank: u8,
    pub elevates_in_active: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub child_address: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentRuntimeInfo {
    pub agent: String,
    pub installed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub providers: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mcp_servers: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HandoffLineage {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lineage_id: Option<String>,
    pub from_machine: String,
    pub from_tab_id: String,
    #[serde(default)]
    pub from_worktree: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_machine: Option<String>,
    /// Names differ between machines, and change. Older daemons leave it out, and name the target as the
    /// daemon that ran the handoff does.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_core_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_tab_id: Option<String>,
    pub method: String,
    #[serde(default)]
    pub moved_at_ms: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HandoffBanner {
    /// `"done"` for native lossless resume; `"info"` (Option A blue) for HANDOFF.md / scrollback handoff.
    pub tone: String,
    pub method: String,
    pub from_machine: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from_core_id: Option<String>,
    pub to_machine: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
    #[serde(default)]
    pub dismissed: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HandoffLogEntry {
    pub at_ms: i64,
    pub level: String,
    pub text: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HandoffIssue {
    /// `"block" | "warn" | "info"`
    pub severity: String,
    pub code: String,
    pub title: String,
    pub detail: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HandoffGitignoredCandidate {
    pub path: String,
    pub size_bytes: u64,
    pub sensitive: bool,
    pub selected: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HandoffPreflightReport {
    pub src_tab_id: String,
    pub src_machine: String,
    pub target_machine: String,
    pub target_online: bool,
    pub agent: String,
    pub target_agent: String,
    pub is_busy: bool,
    pub busy_children: usize,
    pub can_move: bool,
    pub will_fallback: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
    pub estimated_bytes: u64,
    pub mode: String,
    pub source_disposition: String,
    pub code_scope: String,
    pub target_cwd_preview: String,
    pub reuse_worktree: bool,
    #[serde(default)]
    pub issues: Vec<HandoffIssue>,
    #[serde(default)]
    pub gitignored_candidates: Vec<HandoffGitignoredCandidate>,
    #[serde(default)]
    pub target_installed_agents: Vec<AgentRuntimeInfo>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HandoffTransferView {
    pub id: String,
    pub src_tab_id: String,
    pub src_space_id: String,
    pub src_machine: String,
    /// The Core of a peer source. Its name can change.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub src_core_id: Option<String>,
    pub target_machine: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_core_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_tab_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_space_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_cwd: Option<String>,
    pub agent: String,
    pub target_agent: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    pub mode: String,
    pub method: String,
    pub status: String,
    pub stage_idx: u8,
    pub stage_pct: u8,
    #[serde(default)]
    pub used_fallback: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_reason: Option<String>,
    #[serde(default)]
    pub commit_locked: bool,
    #[serde(default)]
    pub target_rollback_unconfirmed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_source_finalize: Option<Value>,
    pub bytes_sent: u64,
    pub bytes_total: u64,
    pub started_at_ms: i64,
    pub updated_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fail_reason: Option<String>,
    #[serde(default)]
    pub logs: Vec<HandoffLogEntry>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionView {
    pub id: String,
    #[serde(default)]
    pub space_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine: Option<String>,
    #[serde(default)]
    pub revision: i64,
    #[serde(default)]
    pub live_epoch: u64,

    pub title: String,
    pub title_source: String,
    #[serde(default)]
    pub jsonl_title: String,

    // Axis 1: DurableIntent (Shelf & Residency)
    pub shelf: String,
    pub residency: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settled_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settled_reason: Option<String>,
    #[serde(default)]
    pub settled_while_working: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snoozed_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snoozed_until: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archived_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unloaded_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snapshot: Option<SessionSnapshot>,

    // Axis 2: Multi-pane LiveRuntime synthesis
    pub own_activity: String,
    pub effective_activity: String,
    #[serde(default)]
    pub is_working_effective: bool,
    #[serde(default)]
    pub has_busy_pane: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_msg: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status_progress: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub working_since: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub working_left_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub awaiting_children_since: Option<i64>,

    // Axis 3: AttentionLedger
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wake: Option<WakeSignalView>,
    #[serde(default)]
    pub unread: bool,
    #[serde(default)]
    pub seen_turn: i64,
    #[serde(default)]
    pub last_turn: i64,
    #[serde(default)]
    pub turn_starts: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary_attention: Option<SessionAttention>,

    // Identity & AgentTranscript
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_known_agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live_agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transcript_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transcript_file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_started_at_ms: Option<i64>,

    // Timestamps
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default)]
    pub last_activity_at: i64,

    // Sub-agents, guards, and PRs
    pub children: ChildrenRollup,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub recent_failed_children: Vec<ChildAgentView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detached_from_tab: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detached_terminal: Option<String>,
    pub guards: SessionGuards,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tracked_prs: Option<Vec<TrackedPr>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff_lineage: Option<HandoffLineage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff_banner: Option<HandoffBanner>,
}

/// One pull request of a branch a session pushed, or (without `number`) a push still waiting for one.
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

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub os: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub arch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installed_agents: Option<Vec<AgentRuntimeInfo>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keeps_running_after_logout: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gh_authenticated: Option<bool>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct MachineStateSnapshot {
    pub core_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine: Option<String>,
    pub head_seq: i64,
    pub projects: BTreeMap<String, ProjectRecord>,
    pub sessions: BTreeMap<String, SessionView>,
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub active_handoffs: Vec<HandoffTransferView>,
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
    SessionPin {
        target: TargetSpec,
        tab_id: String,
        pinned: bool,
        #[serde(default)]
        resume_if_unloaded: Option<bool>,
    },
    SessionSettle {
        target: TargetSpec,
        tab_id: String,
        settled: bool,
        reason: Option<String>,
        #[serde(default)]
        resume_if_unloaded: Option<bool>,
        #[serde(default)]
        cascade: Option<String>,
    },
    SessionKillChild {
        target: TargetSpec,
        tab_id: String,
        address: String,
    },
    SessionDetachChild {
        target: TargetSpec,
        tab_id: String,
        address: String,
        #[serde(default)]
        space_id: Option<String>,
    },
    SessionReattachChild {
        target: TargetSpec,
        tab_id: String,
    },
    SessionSnooze {
        target: TargetSpec,
        tab_id: String,
        until_ms: i64,
        #[serde(default)]
        resume_if_unloaded: Option<bool>,
    },
    SessionWake {
        target: TargetSpec,
        tab_id: String,
        #[serde(default)]
        resume_if_unloaded: Option<bool>,
    },
    SessionDismissWoke {
        target: TargetSpec,
        tab_id: String,
    },
    SessionAwaitChildren {
        target: TargetSpec,
        tab_id: String,
        awaiting: bool,
    },
    SessionMarkUnread {
        target: TargetSpec,
        tab_id: String,
        unread: bool,
    },
    SessionMarkSeen {
        target: TargetSpec,
        tab_id: String,
        seen_turn: i64,
    },
    SessionRename {
        target: TargetSpec,
        tab_id: String,
        title: Option<String>,
    },
    SessionArchive {
        target: TargetSpec,
        tab_id: String,
        archived: bool,
        #[serde(default)]
        resume_if_unloaded: Option<bool>,
    },
    SessionDelete {
        target: TargetSpec,
        tab_id: String,
    },
    SessionUnload {
        target: TargetSpec,
        tab_id: String,
        force: bool,
    },
    SessionAckDormantPane {
        target: TargetSpec,
        tab_id: String,
    },
    /// The user has the thread in front of an active window.
    SessionInFront {
        target: TargetSpec,
        tab_id: String,
    },
    SessionPreview {
        target: TargetSpec,
        tab_id: String,
        #[serde(default)]
        tail: Option<usize>,
    },
    SessionResume {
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
    /// Searches the folders of the projects in `keys`, or of every project, for their icon.
    ProjectRefreshFavicons {
        target: TargetSpec,
        keys: Option<Vec<String>>,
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
        /// Branch the client showed for the existing checkout in `folder`.
        expected_branch: Option<String>,
        /// Folder of the repository that checkout must belong to.
        expected_repo: Option<String>,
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
    SessionHandoffPreflight {
        target: TargetSpec,
        tab_id: String,
        #[serde(default)]
        src_machine: Option<String>,
        target_machine: String,
        #[serde(default)]
        mode: Option<String>,
        #[serde(default)]
        code_scope: Option<String>,
        #[serde(default)]
        cross_agent_fallback: Option<bool>,
        #[serde(default)]
        target_agent: Option<String>,
        #[serde(default)]
        include_gitignored: Vec<String>,
    },
    SessionHandoffStart {
        target: TargetSpec,
        tab_id: String,
        #[serde(default)]
        src_machine: Option<String>,
        target_machine: String,
        #[serde(default)]
        mode: Option<String>,
        #[serde(default)]
        source_disposition: Option<String>,
        #[serde(default)]
        code_scope: Option<String>,
        #[serde(default)]
        cross_agent_fallback: Option<bool>,
        #[serde(default)]
        target_agent: Option<String>,
        #[serde(default)]
        include_gitignored: Vec<String>,
        #[serde(default)]
        wait_for_idle: bool,
        #[serde(default)]
        clean_handoff: bool,
    },
    SessionHandoffCancel {
        target: TargetSpec,
        transfer_id: String,
    },
    SessionHandoffRetry {
        target: TargetSpec,
        transfer_id: String,
    },
    SessionHandoffStatus {
        target: TargetSpec,
        #[serde(default)]
        transfer_id: Option<String>,
    },
    SessionHandoffDismissBanner {
        target: TargetSpec,
        tab_id: String,
    },
    HandoffPeerProbe {
        target: TargetSpec,
        payload: Value,
    },
    HandoffPeerCapture {
        target: TargetSpec,
        payload: Value,
    },
    HandoffPeerPrepareStream {
        target: TargetSpec,
        transfer_id: String,
        kind: String,
        expected_sha256: String,
        total_bytes: u64,
    },
    HandoffPeerStageChunk {
        target: TargetSpec,
        token: String,
        offset: u64,
        data_hex: String,
        is_last: bool,
    },
    HandoffPeerMaterialize {
        target: TargetSpec,
        transfer_id: String,
        payload: Value,
    },
    HandoffPeerActivate {
        target: TargetSpec,
        transfer_id: String,
        payload: Value,
    },
    HandoffPeerFinalizeSource {
        target: TargetSpec,
        transfer_id: String,
        payload: Value,
    },
    HandoffPeerRollback {
        target: TargetSpec,
        transfer_id: String,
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
            Self::ProtocolDescribe
            | Self::PeerRefresh
            | Self::ProjectSyncFavicon { .. }
            | Self::SessionHandoffPreflight { .. }
            | Self::SessionHandoffStart { .. } => None,
            #[cfg(any(debug_assertions, feature = "ui-bridge"))]
            Self::UiInstances
            | Self::UiSnapshot { .. }
            | Self::UiQuery { .. }
            | Self::UiAct { .. }
            | Self::UiWaitSettle { .. }
            | Self::UiEvents { .. } => None,
            Self::StateSnapshot { target }
            | Self::SyncSince { target, .. }
            | Self::SessionPin { target, .. }
            | Self::SessionSettle { target, .. }
            | Self::SessionKillChild { target, .. }
            | Self::SessionDetachChild { target, .. }
            | Self::SessionReattachChild { target, .. }
            | Self::SessionSnooze { target, .. }
            | Self::SessionWake { target, .. }
            | Self::SessionDismissWoke { target, .. }
            | Self::SessionAwaitChildren { target, .. }
            | Self::SessionMarkUnread { target, .. }
            | Self::SessionMarkSeen { target, .. }
            | Self::SessionRename { target, .. }
            | Self::SessionArchive { target, .. }
            | Self::SessionDelete { target, .. }
            | Self::SessionUnload { target, .. }
            | Self::SessionAckDormantPane { target, .. }
            | Self::SessionInFront { target, .. }
            | Self::SessionPreview { target, .. }
            | Self::SessionResume { target, .. }
            | Self::SessionHandoffCancel { target, .. }
            | Self::SessionHandoffRetry { target, .. }
            | Self::SessionHandoffStatus { target, .. }
            | Self::SessionHandoffDismissBanner { target, .. }
            | Self::HandoffPeerProbe { target, .. }
            | Self::HandoffPeerCapture { target, .. }
            | Self::HandoffPeerPrepareStream { target, .. }
            | Self::HandoffPeerStageChunk { target, .. }
            | Self::HandoffPeerMaterialize { target, .. }
            | Self::HandoffPeerActivate { target, .. }
            | Self::HandoffPeerFinalizeSource { target, .. }
            | Self::HandoffPeerRollback { target, .. }
            | Self::ProjectUpsert { target, .. }
            | Self::ProjectRename { target, .. }
            | Self::ProjectSetColor { target, .. }
            | Self::ProjectSetIcon { target, .. }
            | Self::ProjectReadFavicon { target, .. }
            | Self::ProjectRefreshFavicons { target, .. }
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
            Self::SessionPin { .. } => "session.pin",
            Self::SessionSettle { .. } => "session.settle",
            Self::SessionKillChild { .. } => "session.kill_child",
            Self::SessionDetachChild { .. } => "session.detach_child",
            Self::SessionReattachChild { .. } => "session.reattach_child",
            Self::SessionSnooze { .. } => "session.snooze",
            Self::SessionWake { .. } => "session.wake",
            Self::SessionDismissWoke { .. } => "session.dismiss_woke",
            Self::SessionAwaitChildren { .. } => "session.await_children",
            Self::SessionMarkUnread { .. } => "session.mark_unread",
            Self::SessionMarkSeen { .. } => "session.mark_seen",
            Self::SessionRename { .. } => "session.rename",
            Self::SessionArchive { .. } => "session.archive",
            Self::SessionDelete { .. } => "session.delete",
            Self::SessionUnload { .. } => "session.unload",
            Self::SessionAckDormantPane { .. } => "session.ack_dormant_pane",
            Self::SessionInFront { .. } => "session.in_front",
            Self::SessionPreview { .. } => "session.preview",
            Self::SessionResume { .. } => "session.resume",
            Self::ProjectUpsert { .. } => "project.upsert",
            Self::ProjectRename { .. } => "project.rename",
            Self::ProjectSetColor { .. } => "project.set_color",
            Self::ProjectSetIcon { .. } => "project.set_icon",
            Self::ProjectReadFavicon { .. } => "project.read_favicon",
            Self::ProjectSyncFavicon { .. } => "project.sync_favicon",
            Self::ProjectRefreshFavicons { .. } => "project.refresh_favicons",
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
            Self::SessionHandoffPreflight { .. } => "session.handoff.preflight",
            Self::SessionHandoffStart { .. } => "session.handoff.start",
            Self::SessionHandoffCancel { .. } => "session.handoff.cancel",
            Self::SessionHandoffRetry { .. } => "session.handoff.retry",
            Self::SessionHandoffStatus { .. } => "session.handoff.status",
            Self::SessionHandoffDismissBanner { .. } => "session.handoff.dismiss_banner",
            Self::HandoffPeerProbe { .. } => "handoff.peer.probe",
            Self::HandoffPeerCapture { .. } => "handoff.peer.capture",
            Self::HandoffPeerPrepareStream { .. } => "handoff.peer.prepare_stream",
            Self::HandoffPeerStageChunk { .. } => "handoff.peer.stage_chunk",
            Self::HandoffPeerMaterialize { .. } => "handoff.peer.materialize",
            Self::HandoffPeerActivate { .. } => "handoff.peer.activate",
            Self::HandoffPeerFinalizeSource { .. } => "handoff.peer.finalize_source",
            Self::HandoffPeerRollback { .. } => "handoff.peer.rollback",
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

    pub fn mutation_scope(&self) -> Option<String> {
        let target_scope = self.target().and_then(|t| {
            t.machine
                .as_deref()
                .or(t.target_core.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty() && *s != "local" && *s != "all")
        });
        match self {
            Self::SessionPin { tab_id, .. }
            | Self::SessionSettle { tab_id, .. }
            | Self::SessionKillChild { tab_id, .. }
            | Self::SessionDetachChild { tab_id, .. }
            | Self::SessionReattachChild { tab_id, .. }
            | Self::SessionSnooze { tab_id, .. }
            | Self::SessionWake { tab_id, .. }
            | Self::SessionDismissWoke { tab_id, .. }
            | Self::SessionAwaitChildren { tab_id, .. }
            | Self::SessionMarkUnread { tab_id, .. }
            | Self::SessionMarkSeen { tab_id, .. }
            | Self::SessionRename { tab_id, .. }
            | Self::SessionArchive { tab_id, .. }
            | Self::SessionDelete { tab_id, .. }
            | Self::SessionUnload { tab_id, .. }
            | Self::SessionAckDormantPane { tab_id, .. }
            | Self::SessionInFront { tab_id, .. }
            | Self::SessionHandoffDismissBanner { tab_id, .. }
            | Self::SessionResume { tab_id, .. } => {
                let (effective_target, raw_tab) =
                    if let Some((alias, rest)) = tab_id.split_once('/') {
                        (target_scope.unwrap_or(alias), rest)
                    } else {
                        (target_scope.unwrap_or("local"), tab_id.as_str())
                    };
                Some(format!("{}::session::{}", effective_target, raw_tab))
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
            | Self::SessionPreview { .. }
            | Self::ProjectReadFavicon { .. }
            | Self::ProjectSyncFavicon { .. }
            | Self::ProjectRefreshFavicons { .. }
            | Self::SessionHandoffPreflight { .. }
            | Self::SessionHandoffStart { .. }
            | Self::SessionHandoffCancel { .. }
            | Self::SessionHandoffRetry { .. }
            | Self::SessionHandoffStatus { .. }
            | Self::HandoffPeerProbe { .. }
            | Self::HandoffPeerCapture { .. }
            | Self::HandoffPeerPrepareStream { .. }
            | Self::HandoffPeerStageChunk { .. }
            | Self::HandoffPeerMaterialize { .. }
            | Self::HandoffPeerActivate { .. }
            | Self::HandoffPeerFinalizeSource { .. }
            | Self::HandoffPeerRollback { .. }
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
            Self::SessionPin { target, tab_id, .. }
            | Self::SessionSettle { target, tab_id, .. }
            | Self::SessionKillChild { target, tab_id, .. }
            | Self::SessionDetachChild { target, tab_id, .. }
            | Self::SessionReattachChild { target, tab_id }
            | Self::SessionSnooze { target, tab_id, .. }
            | Self::SessionWake { target, tab_id, .. }
            | Self::SessionDismissWoke { target, tab_id }
            | Self::SessionAwaitChildren { target, tab_id, .. }
            | Self::SessionMarkUnread { target, tab_id, .. }
            | Self::SessionMarkSeen { target, tab_id, .. }
            | Self::SessionRename { target, tab_id, .. }
            | Self::SessionArchive { target, tab_id, .. }
            | Self::SessionDelete { target, tab_id }
            | Self::SessionUnload { target, tab_id, .. }
            | Self::SessionAckDormantPane { target, tab_id }
            | Self::SessionInFront { target, tab_id }
            | Self::SessionPreview { target, tab_id, .. } => {
                *target = TargetSpec::default();
                strip_tab(tab_id);
            }
            Self::SessionResume {
                target,
                tab_id,
                fallback_snapshot,
                ..
            } => {
                *target = TargetSpec::default();
                strip_tab(tab_id);
                if let Some(Value::Object(obj)) = fallback_snapshot {
                    for k in ["tabId", "tab_id"] {
                        if let Some(s) = obj.get(k).and_then(|v| v.as_str()).map(str::to_string)
                            && let Some(rest) = s.strip_prefix(&tab_prefix)
                        {
                            obj.insert(k.to_string(), Value::String(rest.to_string()));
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
            Self::ProjectRefreshFavicons { target, keys } => {
                *target = TargetSpec::default();
                for key in keys.iter_mut().flatten() {
                    rewrite_proj(key);
                }
            }
            Self::ProjectReorder { target, order } => {
                *target = TargetSpec::default();
                for entry in order.iter_mut() {
                    rewrite_proj(entry);
                }
            }
            Self::SettingsUpdate { target, patch, .. } => {
                *target = TargetSpec::default();
                if let Some(Value::Array(arr)) = patch.get_mut("projectOrder") {
                    for item in arr.iter_mut() {
                        if let Some(s) = item.as_str().map(str::to_string)
                            && let Some(rest) = s.strip_prefix(&proj_prefix)
                        {
                            *item = Value::String(format!("local::{}", rest));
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
            Self::SessionHandoffDismissBanner { target, tab_id } => {
                *target = TargetSpec::default();
                strip_tab(tab_id);
            }
            Self::SessionHandoffPreflight { target, .. }
            | Self::SessionHandoffStart { target, .. }
            | Self::SessionHandoffCancel { target, .. }
            | Self::SessionHandoffRetry { target, .. }
            | Self::SessionHandoffStatus { target, .. }
            | Self::HandoffPeerProbe { target, .. }
            | Self::HandoffPeerCapture { target, .. }
            | Self::HandoffPeerPrepareStream { target, .. }
            | Self::HandoffPeerStageChunk { target, .. }
            | Self::HandoffPeerMaterialize { target, .. }
            | Self::HandoffPeerActivate { target, .. }
            | Self::HandoffPeerFinalizeSource { target, .. }
            | Self::HandoffPeerRollback { target, .. } => {
                *target = TargetSpec::default();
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
    #[serde(rename = "session.upserted")]
    SessionUpserted {
        core_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        machine: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        seq: Option<i64>,
        session: Box<SessionView>,
    },
    #[serde(rename = "session.removed")]
    SessionRemoved {
        core_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        machine: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        seq: Option<i64>,
        tab_id: String,
    },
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
    #[serde(rename = "handoff.updated")]
    HandoffUpdated {
        core_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        machine: Option<String>,
        transfer: Box<HandoffTransferView>,
    },
}

impl DomainEvent {
    pub fn event_name(&self) -> &'static str {
        match self {
            Self::SessionUpserted { .. } => "session.upserted",
            Self::SessionRemoved { .. } => "session.removed",
            Self::StatePatch { .. } => "state.patch",
            Self::StateSnapshot { .. } => "state.snapshot",
            Self::PeerStatusChanged(_) => "peer.status",
            Self::GitPrUpdated { .. } => "git_pr.updated",
            Self::CleanupStatus { .. } => "cleanup.status",
            Self::MachinesUpdated { .. } => "machines.updated",
            Self::DocSynced { .. } => "doc.synced",
            Self::CoreDisconnected { .. } => "core.disconnected",
            Self::SyncResetRequired { .. } => "sync.reset_required",
            Self::HandoffUpdated { .. } => "handoff.updated",
        }
    }

    pub fn core_id(&self) -> &str {
        match self {
            Self::SessionUpserted { core_id, .. }
            | Self::SessionRemoved { core_id, .. }
            | Self::StatePatch { core_id, .. }
            | Self::StateSnapshot { core_id, .. }
            | Self::GitPrUpdated { core_id, .. }
            | Self::CleanupStatus { core_id, .. }
            | Self::MachinesUpdated { core_id, .. }
            | Self::DocSynced { core_id, .. }
            | Self::CoreDisconnected { core_id, .. }
            | Self::SyncResetRequired { core_id, .. }
            | Self::HandoffUpdated { core_id, .. } => core_id,
            Self::PeerStatusChanged(p) => &p.core_id,
        }
    }

    pub fn seq(&self) -> Option<i64> {
        match self {
            Self::SessionUpserted { seq, .. } | Self::SessionRemoved { seq, .. } => *seq,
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
            Self::SessionUpserted {
                core_id,
                machine,
                seq,
                session,
            } => {
                #[derive(Serialize)]
                struct Ref<'a> {
                    core_id: &'a str,
                    #[serde(skip_serializing_if = "Option::is_none")]
                    machine: Option<&'a str>,
                    #[serde(skip_serializing_if = "Option::is_none")]
                    seq: Option<i64>,
                    session: &'a SessionView,
                }
                Ref {
                    core_id,
                    machine: machine.as_deref(),
                    seq: *seq,
                    session,
                }
                .serialize(serializer)
            }
            Self::SessionRemoved {
                core_id,
                machine,
                seq,
                tab_id,
            } => {
                #[derive(Serialize)]
                struct Ref<'a> {
                    core_id: &'a str,
                    #[serde(skip_serializing_if = "Option::is_none")]
                    machine: Option<&'a str>,
                    #[serde(skip_serializing_if = "Option::is_none")]
                    seq: Option<i64>,
                    tab_id: &'a str,
                }
                Ref {
                    core_id,
                    machine: machine.as_deref(),
                    seq: *seq,
                    tab_id,
                }
                .serialize(serializer)
            }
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
            Self::HandoffUpdated {
                core_id,
                machine,
                transfer,
            } => {
                #[derive(Serialize)]
                struct Ref<'a> {
                    core_id: &'a str,
                    #[serde(skip_serializing_if = "Option::is_none")]
                    machine: Option<&'a str>,
                    transfer: &'a HandoffTransferView,
                }
                Ref {
                    core_id,
                    machine: machine.as_deref(),
                    transfer,
                }
                .serialize(serializer)
            }
        }
    }
}

fn default_true() -> bool {
    true
}
