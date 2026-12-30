use crate::domain::DomainError;
use crate::protocol::domain::{
    ChildAgentView, ChildrenRollup, HandoffBanner, HandoffLineage, SecondaryPaneSnapshot,
    SessionAttention, SessionGuards, SessionSnapshot, SessionView, TrackedPr, WakeOrigin,
    WakeSignalView,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Lines kept of a sleeping session's last output, blank ones included. Same value as
/// `DORMANT_PREVIEW_LINES` in `src/keep_core.ts`.
pub const DORMANT_PREVIEW_LINE_CAP: usize = 20;
pub const RESUME_RESTORE_WOKE_GRACE_MS: i64 = 15_000;
pub const WORKING_HYSTERESIS_MAX_MS: i64 = 120_000;
pub const DEFAULT_WORKING_HYSTERESIS_MS: i64 = 2_000;

const MAX_PREVIEW_LINE_CHARS: usize = 240;
const MAX_TERMINAL_TRACKED_PRS: usize = 2;

fn is_kitty_placeholder(ch: char) -> bool {
    ch == '\u{10EEEE}'
}

fn is_combining_mark(ch: char) -> bool {
    matches!(
        ch as u32,
        0x0300..=0x036F
            | 0x0483..=0x0489
            | 0x0591..=0x05BD
            | 0x0610..=0x061A
            | 0x064B..=0x065F
            | 0x1AB0..=0x1AFF
            | 0x1DC0..=0x1DFF
            | 0x20D0..=0x20FF
            | 0xFE20..=0xFE2F
    )
}

/// Strips ANSI CSI/OSC/ESC sequences, Kitty Unicode graphics placeholders (`U+10EEEE` + combining
/// diacritics), applies carriage-return line overwrites and CSI K line erasures, expands tabs
/// cleanly, and removes C0/C1 control characters so snapshots render as clean plain text.
pub fn strip_ansi_and_controls(raw: &str) -> String {
    let mut line: Vec<char> = Vec::new();
    let mut col: usize = 0;
    let mut skip_kitty_diacritics = false;
    let bytes = raw.as_bytes();
    let mut i = 0;

    while i < bytes.len() {
        let b = bytes[i];
        if b == 0x1b {
            i += 1;
            if i >= bytes.len() {
                break;
            }
            match bytes[i] {
                b'[' => {
                    i += 1;
                    let param_start = i;
                    while i < bytes.len() && (0x20..=0x3f).contains(&bytes[i]) {
                        i += 1;
                    }
                    let final_byte = bytes.get(i).copied().unwrap_or(0);
                    let params = std::str::from_utf8(&bytes[param_start..i]).unwrap_or("");
                    if i < bytes.len() && (0x40..=0x7e).contains(&final_byte) {
                        i += 1;
                    }
                    if final_byte == b'K' {
                        match params.trim() {
                            "" | "0" => {
                                if col < line.len() {
                                    line.truncate(col);
                                }
                            }
                            "1" => {
                                let end = col.min(line.len());
                                for c in &mut line[..end] {
                                    *c = ' ';
                                }
                            }
                            "2" => {
                                line.clear();
                                col = 0;
                            }
                            _ => {}
                        }
                    } else if final_byte == b'G' {
                        let target_col = params
                            .trim()
                            .parse::<usize>()
                            .unwrap_or(1)
                            .saturating_sub(1);
                        col = target_col.min(line.len());
                    }
                }
                b']' | b'P' | b'_' | b'^' | b'X' => {
                    i += 1;
                    while i < bytes.len() {
                        if bytes[i] == 0x07 {
                            i += 1;
                            break;
                        }
                        if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                            i += 2;
                            break;
                        }
                        i += 1;
                    }
                }
                _ => {
                    while i < bytes.len() && (0x20..=0x2f).contains(&bytes[i]) {
                        i += 1;
                    }
                    if i < bytes.len() {
                        i += 1;
                    }
                }
            }
            continue;
        }

        if b == b'\r' {
            col = 0;
            i += 1;
            continue;
        }
        if b == 0x9b {
            i += 1;
            while i < bytes.len() && (0x20..=0x3f).contains(&bytes[i]) {
                i += 1;
            }
            if i < bytes.len() && (0x40..=0x7e).contains(&bytes[i]) {
                i += 1;
            }
            continue;
        }

        let rest = &raw[i..];
        let Some(ch) = rest.chars().next() else {
            break;
        };
        i += ch.len_utf8();

        if ch == '\t' {
            let spaces = 4 - (col % 4);
            for _ in 0..spaces {
                if col < line.len() {
                    line[col] = ' ';
                } else {
                    line.push(' ');
                }
                col += 1;
            }
            continue;
        }
        if is_kitty_placeholder(ch) {
            skip_kitty_diacritics = true;
            continue;
        }
        if skip_kitty_diacritics {
            if is_combining_mark(ch) {
                continue;
            }
            skip_kitty_diacritics = false;
        }
        if ch.is_control() {
            continue;
        }
        while line.len() < col {
            line.push(' ');
        }
        if col < line.len() {
            line[col] = ch;
        } else {
            line.push(ch);
        }
        col += 1;
    }

    line.into_iter().collect::<String>().trim_end().to_string()
}

/// The last `max_lines` lines of a screen without control codes. A run of blank lines becomes one,
/// so steps stay apart, and the result neither starts nor ends with a blank line.
pub fn sanitize_preview_lines(raw_screen: &str, max_lines: usize) -> Vec<String> {
    let mut cleaned: Vec<String> = Vec::new();
    for raw in raw_screen.lines() {
        let line = strip_ansi_and_controls(raw);
        if line.trim().is_empty() {
            if cleaned.last().is_some_and(|last| !last.is_empty()) {
                cleaned.push(String::new());
            }
        } else if line.chars().count() > MAX_PREVIEW_LINE_CHARS {
            let mut truncated: String = line.chars().take(MAX_PREVIEW_LINE_CHARS - 1).collect();
            truncated.push('…');
            cleaned.push(truncated);
        } else {
            cleaned.push(line);
        }
    }
    if cleaned.last().is_some_and(String::is_empty) {
        cleaned.pop();
    }
    preview_tail(&cleaned, max_lines).to_vec()
}

/// The last `max_lines` lines, without a blank one at the cut.
pub fn preview_tail(lines: &[String], max_lines: usize) -> &[String] {
    let tail = &lines[lines.len().saturating_sub(max_lines)..];
    match tail.first() {
        Some(first) if first.is_empty() => &tail[1..],
        _ => tail,
    }
}

/// Bounds projected `tracked_prs` so long-lived sessions do not bloat state snapshots with dozens
/// of historical merged/closed PRs. Always preserves all active (`OPEN` / unresolved) PRs and any
/// PR that triggered a settle (`caused_settle_at.is_some()`), plus the most recent terminal PRs.
pub fn bound_tracked_prs(prs: Vec<TrackedPr>) -> Vec<TrackedPr> {
    if prs.len() <= MAX_TERMINAL_TRACKED_PRS {
        return prs;
    }
    let is_terminal = |pr: &TrackedPr| {
        pr.caused_settle_at.is_none()
            && matches!(
                pr.state.as_deref().map(str::to_ascii_uppercase).as_deref(),
                Some("MERGED") | Some("CLOSED")
            )
    };
    let mut terminal_indices: Vec<usize> = prs
        .iter()
        .enumerate()
        .filter(|(_, pr)| is_terminal(pr))
        .map(|(idx, _)| idx)
        .collect();
    if terminal_indices.len() <= MAX_TERMINAL_TRACKED_PRS {
        return prs;
    }
    terminal_indices.sort_by(|&a, &b| {
        prs[b]
            .last_pushed_at
            .cmp(&prs[a].last_pushed_at)
            .then_with(|| prs[b].number.unwrap_or(0).cmp(&prs[a].number.unwrap_or(0)))
            .then_with(|| prs[a].branch.cmp(&prs[b].branch))
    });
    let keep_terminal: std::collections::HashSet<usize> = terminal_indices
        .into_iter()
        .take(MAX_TERMINAL_TRACKED_PRS)
        .collect();
    prs.into_iter()
        .enumerate()
        .filter(|(idx, pr)| !is_terminal(pr) || keep_terminal.contains(idx))
        .map(|(_, pr)| pr)
        .collect()
}

/// Canonical severity ranking aligned 1:1 with `protocol/session_semantics.json`.
pub fn activity_severity(status: &str) -> u8 {
    match status {
        "pending_approval" => 6,
        "awaiting_input" => 5,
        "failed" => 4,
        "working" => 3,
        "plan_ready" => 2,
        "completed" => 1,
        _ => 0,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ActivityKind {
    Idle,
    Completed,
    PlanReady,
    Working,
    Failed,
    AwaitingInput,
    PendingApproval,
}

impl ActivityKind {
    pub fn severity(self) -> u8 {
        match self {
            Self::PendingApproval => 6,
            Self::AwaitingInput => 5,
            Self::Failed => 4,
            Self::Working => 3,
            Self::PlanReady => 2,
            Self::Completed => 1,
            Self::Idle => 0,
        }
    }

    pub fn as_wire(self) -> &'static str {
        match self {
            Self::PendingApproval => "pending_approval",
            Self::AwaitingInput => "awaiting_input",
            Self::Failed => "failed",
            Self::Working => "working",
            Self::PlanReady => "plan_ready",
            Self::Completed => "completed",
            Self::Idle => "idle",
        }
    }

    pub fn from_wire(raw: &str) -> Self {
        match raw.trim().to_ascii_lowercase().as_str() {
            "pending_approval" | "blocked" | "approval" => Self::PendingApproval,
            "awaiting_input" | "waiting" | "input" => Self::AwaitingInput,
            "failed" | "error" => Self::Failed,
            "working" | "running" | "busy" => Self::Working,
            "plan_ready" | "plan" => Self::PlanReady,
            "completed" | "done" => Self::Completed,
            _ => Self::Idle,
        }
    }

    pub fn is_attention_state(self) -> bool {
        self == Self::Failed || self.waits_on_user()
    }

    /// The agent stopped mid-task until the user answers, so ending its terminal loses the request.
    pub fn waits_on_user(self) -> bool {
        matches!(
            self,
            Self::PendingApproval | Self::AwaitingInput | Self::PlanReady
        )
    }

    /// A pane in this state keeps its terminal: no unload, archive, auto-settle or cleanup.
    pub fn is_busy_for_archive(self) -> bool {
        self == Self::Working || self.waits_on_user()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BlockedKind {
    Permission,
    Question,
    Auth,
    Unknown,
}

impl BlockedKind {
    pub fn as_wire(self) -> &'static str {
        match self {
            Self::Permission => "permission",
            Self::Question => "question",
            Self::Auth => "auth",
            Self::Unknown => "unknown",
        }
    }

    pub fn from_status_kind(kind: Option<&str>, legacy_status: &str) -> Self {
        match kind.map(str::trim).map(str::to_ascii_lowercase).as_deref() {
            Some("question") | Some("awaiting_input") | Some("input") => Self::Question,
            Some("auth") => Self::Auth,
            Some("permission") => Self::Permission,
            Some("unknown") => Self::Unknown,
            _ => {
                if legacy_status.trim().eq_ignore_ascii_case("awaiting_input") {
                    Self::Question
                } else {
                    Self::Permission
                }
            }
        }
    }

    pub fn as_activity_kind(self) -> ActivityKind {
        match self {
            Self::Question => ActivityKind::AwaitingInput,
            Self::Permission | Self::Auth | Self::Unknown => ActivityKind::PendingApproval,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum SettledActiveAnchor {
    Working,
    Blocked(BlockedKind),
    PlanReady,
    Failed,
    ChildWorking,
}

impl SettledActiveAnchor {
    pub fn as_wire(self) -> &'static str {
        match self {
            Self::Working => "working",
            Self::Blocked(BlockedKind::Permission) => "blocked:permission",
            Self::Blocked(BlockedKind::Question) => "blocked:question",
            Self::Blocked(BlockedKind::Auth) => "blocked:auth",
            Self::Blocked(BlockedKind::Unknown) => "blocked:unknown",
            Self::PlanReady => "plan_ready",
            Self::Failed => "failed",
            Self::ChildWorking => "child_working",
        }
    }

    pub fn from_wire(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "working" => Some(Self::Working),
            "blocked:permission" | "blocked" | "permission" | "pending_approval" => {
                Some(Self::Blocked(BlockedKind::Permission))
            }
            "blocked:question" | "question" | "awaiting_input" => {
                Some(Self::Blocked(BlockedKind::Question))
            }
            "blocked:auth" | "auth" => Some(Self::Blocked(BlockedKind::Auth)),
            "blocked:unknown" => Some(Self::Blocked(BlockedKind::Unknown)),
            "plan_ready" => Some(Self::PlanReady),
            "failed" | "error" => Some(Self::Failed),
            "child_working" => Some(Self::ChildWorking),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum SnoozeWakePolicy {
    #[default]
    Never,
    OnEscalation,
}

impl SnoozeWakePolicy {
    pub fn from_wire(raw: Option<&str>) -> Self {
        match raw.map(str::trim) {
            Some("on_escalation") => Self::OnEscalation,
            _ => Self::Never,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ActivityState {
    Idle,
    Working {
        since_ms: i64,
        progress: Option<u8>,
        msg: Option<String>,
    },
    Blocked {
        kind: BlockedKind,
        progress: Option<u8>,
        msg: Option<String>,
    },
    Done,
    PlanReady,
    Failed {
        exit_code: Option<i32>,
        msg: Option<String>,
    },
}

impl ActivityState {
    pub fn kind(&self) -> ActivityKind {
        match self {
            Self::Idle => ActivityKind::Idle,
            Self::Working { .. } => ActivityKind::Working,
            Self::Blocked { kind, .. } => kind.as_activity_kind(),
            Self::Done => ActivityKind::Completed,
            Self::PlanReady => ActivityKind::PlanReady,
            Self::Failed { .. } => ActivityKind::Failed,
        }
    }

    pub fn active_anchor(&self) -> Option<SettledActiveAnchor> {
        match self {
            Self::Working { .. } => Some(SettledActiveAnchor::Working),
            Self::Blocked { kind, .. } => Some(SettledActiveAnchor::Blocked(*kind)),
            Self::PlanReady => Some(SettledActiveAnchor::PlanReady),
            Self::Idle | Self::Done | Self::Failed { .. } => None,
        }
    }

    pub fn snooze_anchor(&self) -> Option<SettledActiveAnchor> {
        match self {
            Self::Failed { .. } => Some(SettledActiveAnchor::Failed),
            _ => self.active_anchor(),
        }
    }

    pub fn is_busy_for_archive(&self) -> bool {
        self.kind().is_busy_for_archive()
    }

    /// The pane itself needs the user: it waits for an answer or it failed.
    fn is_escalation(&self) -> bool {
        self.kind().is_attention_state()
    }

    fn blocks_awaiting_children(&self) -> bool {
        self.is_busy_for_archive() || matches!(self, Self::Failed { .. })
    }

    pub fn is_working(&self) -> bool {
        matches!(self, Self::Working { .. })
    }

    pub fn as_wire_status(&self) -> &'static str {
        self.kind().as_wire()
    }

    pub fn status_kind(&self) -> Option<&'static str> {
        match self {
            Self::Blocked { kind, .. } => Some(kind.as_wire()),
            _ => None,
        }
    }

    pub fn status_msg(&self) -> Option<&str> {
        match self {
            Self::Working { msg, .. } | Self::Blocked { msg, .. } | Self::Failed { msg, .. } => {
                msg.as_deref().filter(|s| !s.trim().is_empty())
            }
            _ => None,
        }
    }

    pub fn status_progress(&self) -> Option<u8> {
        match self {
            Self::Working { progress, .. } | Self::Blocked { progress, .. } => *progress,
            _ => None,
        }
    }

    pub fn working_since(&self) -> Option<i64> {
        match self {
            Self::Working { since_ms, .. } => Some(*since_ms),
            _ => None,
        }
    }

    pub fn from_wire(
        raw_status: &str,
        status_kind: Option<&str>,
        status_msg: Option<&str>,
        status_progress: Option<u8>,
        working_since: Option<i64>,
        now_ms: i64,
    ) -> Self {
        let low = raw_status.trim().to_ascii_lowercase();
        let clean_msg = status_msg
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        match low.as_str() {
            "working" | "running" | "busy" => Self::Working {
                since_ms: working_since.unwrap_or(now_ms),
                progress: status_progress,
                msg: clean_msg,
            },
            "pending_approval" | "blocked" | "approval" | "awaiting_input" | "waiting"
            | "input" => {
                let kind = BlockedKind::from_status_kind(status_kind, &low);
                Self::Blocked {
                    kind,
                    progress: status_progress,
                    msg: clean_msg,
                }
            }
            "plan_ready" | "plan" => Self::PlanReady,
            "completed" | "done" => Self::Done,
            "failed" | "error" => Self::Failed {
                exit_code: None,
                msg: clean_msg,
            },
            _ => Self::Idle,
        }
    }
}

/// Pure placement shelf: mutually exclusive, contains zero attention/wake/UI-working flags.
/// Child baselines only exist inside `Settled` and `Snoozed` variants by construction.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Shelf {
    Active {
        activated_at: i64,
    },
    Pinned {
        pinned_at: i64,
    },
    Settled {
        settled_at: i64,
        reason: String,
        anchor: Option<SettledActiveAnchor>,
        child_baseline: BTreeMap<String, String>,
    },
    Snoozed {
        snoozed_at: i64,
        until_ms: i64,
        anchor: Option<SettledActiveAnchor>,
        child_baseline: BTreeMap<String, String>,
    },
    Archived {
        archived_at: i64,
        settled_at: i64,
    },
}

impl Shelf {
    pub fn as_wire(&self) -> &'static str {
        match self {
            Self::Active { .. } => "active",
            Self::Pinned { .. } => "pinned",
            Self::Settled { .. } => "settled",
            Self::Snoozed { .. } => "snoozed",
            Self::Archived { .. } => "archived",
        }
    }

    /// Transition into `Shelf::Active` stamping `activated_at = now` only when entering
    /// from another shelf. Preserves the existing `activated_at` on `Active -> Active` so
    /// clearing a wake signal or repeating a no-op unsettle/wake never renews the idle window.
    pub fn activate(&mut self, now: i64) {
        if !matches!(self, Self::Active { .. }) {
            *self = Self::Active { activated_at: now };
        }
    }
}

/// The app reports the thread in front at once and then every 15 minutes, so a thread settles at most 45 minutes
/// earlier than its full idle window after the last use.
const IDLE_WINDOW_RENEW_MS: i64 = 30 * 60_000;

/// Residency axis orthogonal to Shelf and Attention.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Dormancy {
    Live,
    Dormant { unloaded_at: i64 },
}

impl Dormancy {
    pub fn is_unloaded(&self) -> bool {
        !matches!(self, Self::Live)
    }

    pub fn unloaded_at(&self) -> Option<i64> {
        match self {
            Self::Live => None,
            Self::Dormant { unloaded_at } => Some(*unloaded_at),
        }
    }
}

/// CLI conversation transcript associated with a session's active pane.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AgentTranscript {
    pub agent: Option<String>,
    pub transcript_id: Option<String>,
    pub transcript_file: Option<String>,
    pub started_at_ms: Option<i64>,
}

/// Non-persistent worker discovery/enrichment timestamps.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct EnrichmentMeta {
    pub jsonl_title_checked_at: i64,
    pub session_discovery_checked_at: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WakeSignal {
    pub seq: u64,
    pub origin: WakeOrigin,
    pub woke_at_ms: i64,
    pub awaiting_restore_settle: bool,
    pub restore_grace_until_ms: Option<i64>,
}

impl WakeSignal {
    pub fn to_view(&self) -> WakeSignalView {
        WakeSignalView {
            seq: self.seq,
            origin: self.origin.clone(),
            woke_at_ms: self.woke_at_ms,
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct AttentionLedger {
    pub wake: Option<WakeSignal>,
    pub next_wake_seq: u64,
    pub unread: bool,
    pub seen_turn: i64,
    pub last_turn: i64,
    pub turn_starts: i64,
}

impl AttentionLedger {
    fn alloc_wake_seq(&mut self) -> u64 {
        let seq = self.next_wake_seq.max(1);
        self.next_wake_seq = seq.saturating_add(1);
        seq
    }

    fn clear_wake(&mut self) {
        self.wake = None;
    }
}

/// One pane's live terminal observation without lossy tab-level early flattening.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PaneObservation {
    pub pane_id: String,
    pub terminal: Option<String>,
    pub activity: ActivityState,
    pub since_ms: Option<i64>,
    pub turn: i64,
    pub agent: Option<String>,
    pub is_bare_shell: bool,
}

/// The commands that the user ran in the panes of a tab, see `CommandWatch`. All 0 without one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CommandHold {
    Running,
    Ended { at: i64, output_until: i64 },
}

impl Default for CommandHold {
    fn default() -> Self {
        Self::Ended {
            at: 0,
            output_until: 0,
        }
    }
}

/// Ephemeral runtime state observed from `herdr-core` + `LiveTerminalForest`.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct LiveRuntime {
    pub panes: Vec<PaneObservation>,
    pub has_working_pane: bool,
    pub has_busy_pane: bool,
    pub has_term_pane: bool,
    pub max_turn: i64,
    pub children: ChildrenRollup,
    pub recent_failed_children: Vec<ChildAgentView>,
    pub has_pending_child_failure: bool,
    pub detached_from_tab: Option<String>,
    pub detached_terminal: Option<String>,
    pub live_epoch: u64,
    /// Only the scheduler fills it in, before it asks for `unload_eligibility`.
    pub commands: CommandHold,
}

impl LiveRuntime {
    pub fn from_panes_and_children(
        panes: Vec<PaneObservation>,
        children: ChildrenRollup,
        recent_failed_children: Vec<ChildAgentView>,
        has_pending_child_failure: bool,
        detached_from: Option<(String, String)>,
        live_epoch: u64,
    ) -> Self {
        let has_working_pane = panes.iter().any(|p| p.activity.is_working());
        let has_busy_pane = panes.iter().any(|p| p.activity.is_busy_for_archive());
        let has_term_pane = panes.iter().any(|p| p.terminal.is_some());
        let max_turn = panes.iter().map(|p| p.turn).max().unwrap_or(0);
        let (detached_from_tab, detached_terminal) = match detached_from {
            Some((t, a)) => (Some(t), Some(a)),
            None => (None, None),
        };
        Self {
            panes,
            has_working_pane,
            has_busy_pane,
            has_term_pane,
            max_turn,
            children,
            recent_failed_children,
            has_pending_child_failure,
            detached_from_tab,
            detached_terminal,
            live_epoch,
            commands: CommandHold::default(),
        }
    }

    pub fn highest_pane(&self) -> Option<&PaneObservation> {
        self.panes
            .iter()
            .max_by_key(|p| p.activity.kind().severity())
    }

    #[cfg(test)]
    pub fn highest_pane_activity(&self) -> Option<&ActivityState> {
        self.highest_pane().map(|p| &p.activity)
    }

    pub fn highest_working_since(&self) -> Option<i64> {
        self.panes
            .iter()
            .filter_map(|p| p.activity.working_since())
            .min()
    }
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct PersistedActivity {
    pub state: ActivityState,
    /// Preserved while a Working pane runs in parallel with a higher-severity Failed/Blocked pane.
    pub working_since: Option<i64>,
    pub working_left_at: Option<i64>,
}

impl Default for PersistedActivity {
    fn default() -> Self {
        Self {
            state: ActivityState::Idle,
            working_since: None,
            working_left_at: None,
        }
    }
}

/// Encapsulated First-Class Session Aggregate (SSOT for durable intent + attention).
/// External callers mutate via `apply_event` and query via domain methods / `project`.
#[derive(Clone, Debug, PartialEq)]
pub struct SessionAggregate {
    id: String,
    space_id: String,
    workspace_folder: String,
    title: String,
    title_source: String,
    last_seen_tab_name: String,
    jsonl_title: String,
    enrichment: EnrichmentMeta,
    created_at: i64,
    updated_at: i64,
    last_activity_at: i64,
    shelf: Shelf,
    dormancy: Dormancy,
    awaiting_children_since: Option<i64>,
    activity: PersistedActivity,
    attention: AttentionLedger,
    snapshot: Option<SessionSnapshot>,
    last_known_agent: Option<String>,
    transcript: AgentTranscript,
    handoff_lineage: Option<HandoffLineage>,
    handoff_banner: Option<HandoffBanner>,
    revision: i64,
}

/// Serialization DTO strictly for the `store.rs` persistence boundary ("Parse, don't validate").
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredSessionRow {
    pub id: String,
    pub space_id: String,
    #[serde(default)]
    pub workspace_folder: String,
    pub title: String,
    pub title_source: String,
    pub last_seen_tab_name: String,
    pub jsonl_title: String,
    pub jsonl_title_checked_at: i64,
    pub session_discovery_checked_at: i64,
    pub created_at: i64,
    pub updated_at: i64,
    pub last_activity_at: i64,
    pub shelf_state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub activated_at: Option<i64>,
    pub pinned_at: Option<i64>,
    pub settled_at: Option<i64>,
    pub settled_reason: Option<String>,
    pub settled_active_anchor: Option<String>,
    pub snoozed_at: Option<i64>,
    pub snoozed_until: Option<i64>,
    pub archived_at: Option<i64>,
    pub child_baseline: Option<BTreeMap<String, String>>,
    pub dormant: bool,
    pub unloaded_at: Option<i64>,
    pub last_status: String,
    pub working_since: Option<i64>,
    pub working_left_at: Option<i64>,
    #[serde(default)]
    pub awaiting_children_since: Option<i64>,
    pub status_kind: Option<String>,
    pub status_msg: Option<String>,
    pub status_progress: Option<u8>,
    pub wake: Option<WakeSignal>,
    pub next_wake_seq: u64,
    pub unread: bool,
    pub seen_turn: i64,
    pub last_turn: i64,
    pub turn_starts: i64,
    pub snapshot: Option<SessionSnapshot>,
    pub last_known_agent: Option<String>,
    pub live_agent: Option<String>,
    pub transcript_id: Option<String>,
    pub transcript_file: Option<String>,
    pub agent_started_at_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff_lineage: Option<HandoffLineage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff_banner: Option<HandoffBanner>,
    pub revision: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UnloadEligibility {
    Ineligible,
    Due,
    DeferredUntil(i64),
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SessionDeadlines {
    pub snooze_wake_at: Option<i64>,
    pub working_hysteresis_at: Option<i64>,
    pub auto_settle_days_at: Option<i64>,
    pub next_deadline_ms: Option<i64>,
    pub wake_due: bool,
    pub days_settle_due: bool,
    pub unload: Option<UnloadEligibility>,
}

#[derive(Clone, Debug)]
pub struct SessionAutomationPolicy {
    pub working_hysteresis_ms: i64,
    pub auto_settle_on_merge: bool,
    pub auto_settle_days: Option<i64>,
    pub keep_open_prs: bool,
    pub unload_settled: bool,
    pub unload_snoozed: bool,
    pub unload_grace_ms: i64,
    pub auto_resume_on_unsettle: bool,
}

impl SessionAggregate {
    pub fn new_default(tab_id: &str, now_ms: i64) -> Self {
        Self {
            id: tab_id.to_string(),
            space_id: String::new(),
            workspace_folder: String::new(),
            title: "Session".to_string(),
            title_source: "auto".to_string(),
            last_seen_tab_name: String::new(),
            jsonl_title: String::new(),
            enrichment: EnrichmentMeta::default(),
            created_at: now_ms,
            updated_at: now_ms,
            last_activity_at: now_ms,
            shelf: Shelf::Active {
                activated_at: now_ms,
            },
            dormancy: Dormancy::Live,
            awaiting_children_since: None,
            activity: PersistedActivity::default(),
            attention: AttentionLedger {
                next_wake_seq: 1,
                ..Default::default()
            },
            snapshot: None,
            last_known_agent: None,
            transcript: AgentTranscript::default(),
            handoff_lineage: None,
            handoff_banner: None,
            revision: 0,
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn new_from_live(
        tab_id: &str,
        space_id: &str,
        now_ms: i64,
        last_activity_at: i64,
        activity: ActivityState,
        last_turn: i64,
        tab_active: bool,
        last_known_agent: Option<String>,
    ) -> Self {
        let mut s = Self::new_default(tab_id, now_ms);
        s.space_id = space_id.to_string();
        s.last_activity_at = last_activity_at;
        s.shelf = Shelf::Active {
            activated_at: last_activity_at,
        };
        s.activity.working_since = activity.working_since();
        s.activity.state = activity;
        s.attention.last_turn = last_turn;
        s.attention.seen_turn = if tab_active { last_turn } else { 0 };
        s.last_known_agent = last_known_agent.filter(|ag| !ag.is_empty() && ag != "shell");
        s
    }

    pub fn from_persisted_row(row: StoredSessionRow) -> Self {
        let now_fallback = row.updated_at.max(row.created_at);
        let activity_state = ActivityState::from_wire(
            &row.last_status,
            row.status_kind.as_deref(),
            row.status_msg.as_deref(),
            row.status_progress,
            row.working_since,
            now_fallback,
        );
        let anchor = row
            .settled_active_anchor
            .as_deref()
            .and_then(SettledActiveAnchor::from_wire);
        let baseline = row.child_baseline.unwrap_or_default();

        let shelf = match row.shelf_state.as_str() {
            "archived" => Shelf::Archived {
                archived_at: row.archived_at.unwrap_or(now_fallback),
                settled_at: row.settled_at.or(row.archived_at).unwrap_or(now_fallback),
            },
            "snoozed" if row.snoozed_until.is_some() => Shelf::Snoozed {
                snoozed_at: row.snoozed_at.unwrap_or(now_fallback),
                until_ms: row.snoozed_until.unwrap_or(now_fallback),
                anchor,
                child_baseline: baseline,
            },
            "settled" => Shelf::Settled {
                settled_at: row.settled_at.unwrap_or(now_fallback),
                reason: row
                    .settled_reason
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| "manual".to_string()),
                anchor,
                child_baseline: baseline,
            },
            "pinned" => Shelf::Pinned {
                pinned_at: row.pinned_at.unwrap_or(now_fallback),
            },
            _ => Shelf::Active {
                activated_at: row.activated_at.unwrap_or(row.last_activity_at),
            },
        };

        let dormancy = if row.dormant {
            Dormancy::Dormant {
                unloaded_at: row.unloaded_at.unwrap_or(now_fallback),
            }
        } else {
            Dormancy::Live
        };

        let wake = match shelf {
            Shelf::Active { .. } => row.wake,
            _ => None,
        };

        let (unread, seen_turn) = match shelf {
            Shelf::Settled { .. } | Shelf::Archived { .. } => {
                (false, row.seen_turn.max(row.last_turn))
            }
            _ => (row.unread, row.seen_turn),
        };

        let working_since = row.working_since.or_else(|| activity_state.working_since());
        let working_left_at = if working_since.is_some()
            && !matches!(
                activity_state,
                ActivityState::Blocked { .. } | ActivityState::Failed { .. }
            ) {
            row.working_left_at
        } else {
            None
        };

        let awaiting_children_since = match (&shelf, &dormancy) {
            (Shelf::Active { .. }, Dormancy::Live)
                if !activity_state.blocks_awaiting_children() && working_left_at.is_none() =>
            {
                row.awaiting_children_since
            }
            _ => None,
        };

        Self {
            id: row.id,
            space_id: row.space_id,
            workspace_folder: row.workspace_folder,
            title: row.title,
            title_source: if row.title_source == "manual" {
                "manual".into()
            } else {
                "auto".into()
            },
            last_seen_tab_name: row.last_seen_tab_name,
            jsonl_title: row.jsonl_title,
            enrichment: EnrichmentMeta {
                jsonl_title_checked_at: row.jsonl_title_checked_at,
                session_discovery_checked_at: row.session_discovery_checked_at,
            },
            created_at: row.created_at,
            updated_at: row.updated_at,
            last_activity_at: row.last_activity_at,
            shelf,
            dormancy,
            awaiting_children_since,
            activity: PersistedActivity {
                state: activity_state,
                working_since,
                working_left_at,
            },
            attention: AttentionLedger {
                wake,
                next_wake_seq: row.next_wake_seq.max(1),
                unread,
                seen_turn,
                last_turn: row.last_turn,
                turn_starts: row.turn_starts,
            },
            snapshot: row.snapshot,
            last_known_agent: row.last_known_agent,
            transcript: AgentTranscript {
                agent: row.live_agent,
                transcript_id: row.transcript_id,
                transcript_file: row.transcript_file,
                started_at_ms: row.agent_started_at_ms,
            },
            handoff_lineage: row.handoff_lineage,
            handoff_banner: row.handoff_banner,
            revision: row.revision,
        }
    }

    pub fn to_persisted_row(&self) -> StoredSessionRow {
        let (
            activated_at,
            pinned_at,
            settled_at,
            settled_reason,
            settled_active_anchor,
            snoozed_at,
            snoozed_until,
            archived_at,
            child_baseline,
        ) = match &self.shelf {
            Shelf::Active { activated_at } => (
                Some(*activated_at),
                None,
                None,
                None,
                None,
                None,
                None,
                None,
                None,
            ),
            Shelf::Pinned { pinned_at } => (
                None,
                Some(*pinned_at),
                None,
                None,
                None,
                None,
                None,
                None,
                None,
            ),
            Shelf::Settled {
                settled_at,
                reason,
                anchor,
                child_baseline,
            } => (
                None,
                None,
                Some(*settled_at),
                Some(reason.clone()),
                anchor.map(|a| a.as_wire().to_string()),
                None,
                None,
                None,
                Some(child_baseline.clone()),
            ),
            Shelf::Snoozed {
                snoozed_at,
                until_ms,
                anchor,
                child_baseline,
            } => (
                None,
                None,
                None,
                None,
                anchor.map(|a| a.as_wire().to_string()),
                Some(*snoozed_at),
                Some(*until_ms),
                None,
                Some(child_baseline.clone()),
            ),
            Shelf::Archived {
                archived_at,
                settled_at,
            } => (
                None,
                None,
                Some(*settled_at),
                Some("manual".to_string()),
                None,
                None,
                None,
                Some(*archived_at),
                None,
            ),
        };

        StoredSessionRow {
            id: self.id.clone(),
            space_id: self.space_id.clone(),
            workspace_folder: self.workspace_folder.clone(),
            title: self.title.clone(),
            title_source: self.title_source.clone(),
            last_seen_tab_name: self.last_seen_tab_name.clone(),
            jsonl_title: self.jsonl_title.clone(),
            jsonl_title_checked_at: self.enrichment.jsonl_title_checked_at,
            session_discovery_checked_at: self.enrichment.session_discovery_checked_at,
            created_at: self.created_at,
            updated_at: self.updated_at,
            last_activity_at: self.last_activity_at,
            shelf_state: self.shelf.as_wire().to_string(),
            activated_at,
            pinned_at,
            settled_at,
            settled_reason,
            settled_active_anchor,
            snoozed_at,
            snoozed_until,
            archived_at,
            child_baseline,
            dormant: self.dormancy.is_unloaded(),
            unloaded_at: self.dormancy.unloaded_at(),
            last_status: self.activity.state.as_wire_status().to_string(),
            working_since: self.activity.working_since,
            working_left_at: self.activity.working_left_at,
            awaiting_children_since: self.awaiting_children_since,
            status_kind: self.activity.state.status_kind().map(str::to_string),
            status_msg: self.activity.state.status_msg().map(str::to_string),
            status_progress: self.activity.state.status_progress(),
            wake: self.attention.wake.clone(),
            next_wake_seq: self.attention.next_wake_seq,
            unread: self.attention.unread,
            seen_turn: self.attention.seen_turn,
            last_turn: self.attention.last_turn,
            turn_starts: self.attention.turn_starts,
            snapshot: self.snapshot.clone(),
            last_known_agent: self.last_known_agent.clone(),
            live_agent: self.transcript.agent.clone(),
            transcript_id: self.transcript.transcript_id.clone(),
            transcript_file: self.transcript.transcript_file.clone(),
            agent_started_at_ms: self.transcript.started_at_ms,
            handoff_lineage: self.handoff_lineage.clone(),
            handoff_banner: self.handoff_banner.clone(),
            revision: self.revision,
        }
    }

    // ---- Read-only Accessors ----
    pub fn id(&self) -> &str {
        &self.id
    }
    pub fn space_id(&self) -> &str {
        &self.space_id
    }
    pub fn workspace_folder(&self) -> &str {
        &self.workspace_folder
    }
    pub fn title(&self) -> &str {
        &self.title
    }
    pub fn title_source(&self) -> &str {
        &self.title_source
    }
    pub fn last_seen_tab_name(&self) -> &str {
        &self.last_seen_tab_name
    }
    pub fn jsonl_title(&self) -> &str {
        &self.jsonl_title
    }
    pub fn jsonl_title_checked_at(&self) -> i64 {
        self.enrichment.jsonl_title_checked_at
    }
    pub fn session_discovery_checked_at(&self) -> i64 {
        self.enrichment.session_discovery_checked_at
    }
    pub fn created_at(&self) -> i64 {
        self.created_at
    }
    pub fn revision(&self) -> i64 {
        self.revision
    }
}

#[cfg(test)]
impl SessionAggregate {
    pub fn shelf_wire(&self) -> &'static str {
        self.shelf.as_wire()
    }
}

impl SessionAggregate {
    pub fn is_pinned(&self) -> bool {
        matches!(self.shelf, Shelf::Pinned { .. })
    }
    pub fn is_settled(&self) -> bool {
        matches!(self.shelf, Shelf::Settled { .. })
    }
    pub fn settled_at(&self) -> Option<i64> {
        match self.shelf {
            Shelf::Settled { settled_at, .. } | Shelf::Archived { settled_at, .. } => {
                Some(settled_at)
            }
            _ => None,
        }
    }
}

#[cfg(test)]
impl SessionAggregate {
    pub fn snoozed_until(&self) -> Option<i64> {
        match self.shelf {
            Shelf::Snoozed { until_ms, .. } => Some(until_ms),
            _ => None,
        }
    }
}

impl SessionAggregate {
    pub fn is_archived(&self) -> bool {
        matches!(self.shelf, Shelf::Archived { .. })
    }
}

#[cfg(test)]
impl SessionAggregate {
    pub fn archived_at(&self) -> Option<i64> {
        match self.shelf {
            Shelf::Archived { archived_at, .. } => Some(archived_at),
            _ => None,
        }
    }
    pub fn has_shelved_anchor(&self) -> bool {
        match &self.shelf {
            Shelf::Settled { anchor, .. } | Shelf::Snoozed { anchor, .. } => anchor.is_some(),
            _ => false,
        }
    }
}

impl SessionAggregate {
    pub fn child_baseline(&self) -> Option<&BTreeMap<String, String>> {
        match &self.shelf {
            Shelf::Settled { child_baseline, .. } | Shelf::Snoozed { child_baseline, .. } => {
                Some(child_baseline)
            }
            _ => None,
        }
    }
    pub fn is_dormant(&self) -> bool {
        self.dormancy.is_unloaded()
    }
}

#[cfg(test)]
impl SessionAggregate {
    pub fn updated_at(&self) -> i64 {
        self.updated_at
    }
    pub fn last_activity_at(&self) -> i64 {
        self.last_activity_at
    }
    pub fn awaiting_children_since(&self) -> Option<i64> {
        self.awaiting_children_since
    }
    pub fn is_unread(&self) -> bool {
        self.attention.unread
    }
    pub fn wake(&self) -> Option<&WakeSignal> {
        self.attention.wake.as_ref()
    }
    pub fn seen_turn(&self) -> i64 {
        self.attention.seen_turn
    }
    pub fn last_turn(&self) -> i64 {
        self.attention.last_turn
    }
    pub fn turn_starts(&self) -> i64 {
        self.attention.turn_starts
    }
    pub fn activity(&self) -> &ActivityState {
        &self.activity.state
    }
}

impl SessionAggregate {
    pub fn snapshot(&self) -> Option<&SessionSnapshot> {
        self.snapshot.as_ref()
    }
    pub fn live_agent(&self) -> Option<&str> {
        self.transcript.agent.as_deref()
    }
    pub fn transcript(&self) -> &AgentTranscript {
        &self.transcript
    }
    pub fn last_known_agent(&self) -> Option<&str> {
        self.last_known_agent.as_deref()
    }
    pub fn transcript_id(&self) -> Option<&str> {
        self.transcript.transcript_id.as_deref()
    }
    pub fn transcript_file(&self) -> Option<&str> {
        self.transcript.transcript_file.as_deref()
    }
    pub fn agent_started_at_ms(&self) -> Option<i64> {
        self.transcript.started_at_ms
    }
    #[allow(dead_code)]
    pub fn handoff_lineage(&self) -> Option<&HandoffLineage> {
        self.handoff_lineage.as_ref()
    }
    #[allow(dead_code)]
    pub fn handoff_banner(&self) -> Option<&HandoffBanner> {
        self.handoff_banner.as_ref()
    }

    // ---- Domain Policy & Deadline Queries (Zero external raw field re-derivation) ----
    pub fn is_snooze_expired(&self, now_ms: i64) -> bool {
        matches!(self.shelf, Shelf::Snoozed { until_ms, .. } if until_ms <= now_ms)
    }

    pub fn is_auto_settle_eligible(&self) -> bool {
        matches!(self.shelf, Shelf::Active { .. })
    }

    /// Timestamp when an idle `Active` session becomes eligible for `inactive` auto-settle.
    /// Symmetric with `unload_eligibility`: takes `activated_at.max(last_activity_at) + N days`,
    /// so returning to `Active` (unsettle, wake, snooze expiry, unpin, unarchive, auto-wake)
    /// grants a fresh N-day window without mutating `last_activity_at`.
    pub fn idle_settle_due_at(&self, cfg: &SessionAutomationPolicy) -> Option<i64> {
        Some(self.idle_window_start()? + cfg.auto_settle_days? * 86_400_000)
    }

    fn idle_window_start(&self) -> Option<i64> {
        let Shelf::Active { activated_at } = self.shelf else {
            return None;
        };
        Some(activated_at.max(self.last_activity_at))
    }

    /// Whether `SessionEvent::InFront` is worth a write.
    pub fn idle_window_is_old(&self, now: i64) -> bool {
        self.idle_window_start()
            .is_some_and(|start| now - start >= IDLE_WINDOW_RENEW_MS)
    }

    pub fn is_own_working_effective(&self, rt: &LiveRuntime) -> bool {
        !self.is_dormant()
            && (rt.has_working_pane
                || self.activity.state.is_working()
                || self.activity.working_left_at.is_some())
    }

    pub fn is_awaiting_children_active(&self, rt: &LiveRuntime) -> bool {
        matches!(self.shelf, Shelf::Active { .. })
            && !self.is_dormant()
            && self.awaiting_children_since.is_some()
            && !self.is_own_working_effective(rt)
            && !rt.has_busy_pane
            && !self.activity.state.blocks_awaiting_children()
            && rt.children.working > 0
            && rt.children.attention == 0
            && rt.children.failed == 0
            && !rt.has_pending_child_failure
    }

    fn try_await_children(
        &mut self,
        now: i64,
        live_activity: Option<&ActivityState>,
        has_working_children: bool,
        has_attention_or_failed_children: bool,
    ) -> bool {
        if !matches!(self.shelf, Shelf::Active { .. })
            || self.dormancy.is_unloaded()
            || self.activity.state.blocks_awaiting_children()
            || live_activity.is_some_and(ActivityState::blocks_awaiting_children)
            || self.activity.working_left_at.is_some()
            || !has_working_children
            || has_attention_or_failed_children
        {
            return false;
        }

        self.awaiting_children_since.get_or_insert(now);
        self.attention.unread = false;
        self.attention.seen_turn = self.attention.seen_turn.max(self.attention.last_turn);
        self.attention.clear_wake();
        true
    }

    pub fn is_working_effective(&self, rt: &LiveRuntime, now_ms: i64) -> bool {
        let _ = now_ms;
        self.is_own_working_effective(rt) || self.is_awaiting_children_active(rt)
    }

    pub fn unload_eligibility(
        &self,
        rt: &LiveRuntime,
        cfg: &SessionAutomationPolicy,
        now_ms: i64,
    ) -> UnloadEligibility {
        if self.is_dormant() || rt.has_busy_pane || rt.children.total > 0 || !rt.has_term_pane {
            return UnloadEligibility::Ineligible;
        }
        let state_ts = match self.shelf {
            Shelf::Settled { settled_at, .. } if cfg.unload_settled => settled_at,
            Shelf::Snoozed { snoozed_at, .. } if cfg.unload_snoozed => snoozed_at,
            _ => return UnloadEligibility::Ineligible,
        };
        let CommandHold::Ended { at, output_until } = rt.commands else {
            return UnloadEligibility::Ineligible;
        };
        let idle_since = state_ts.max(self.last_activity_at).max(at);
        let due = (idle_since + cfg.unload_grace_ms).max(output_until);
        if due <= now_ms {
            UnloadEligibility::Due
        } else {
            UnloadEligibility::DeferredUntil(due)
        }
    }

    pub fn next_deadlines(
        &self,
        rt: &LiveRuntime,
        pending_open_pr: bool,
        pr_settle_ready: bool,
        cfg: &SessionAutomationPolicy,
        shared_evaluated_at: Option<i64>,
        now_ms: i64,
    ) -> SessionDeadlines {
        let mut out = SessionDeadlines::default();
        let mut push_dl = |ts: i64| {
            out.next_deadline_ms = Some(out.next_deadline_ms.map_or(ts, |cur| cur.min(ts)));
        };
        let is_busy = rt.has_busy_pane || rt.children.has_active;

        // 1. Working hysteresis deadline
        if !self.is_archived()
            && rt.has_term_pane
            && let Some(left_at) = self.activity.working_left_at
        {
            let due = left_at + cfg.working_hysteresis_ms;
            out.working_hysteresis_at = Some(due);
            if due > now_ms {
                push_dl(due);
            } else if shared_evaluated_at.is_some_and(|r| due > r) && !is_busy {
                push_dl(now_ms + 50);
            }
        }

        // 2. Snooze expiry deadline
        if let Shelf::Snoozed { until_ms, .. } = self.shelf {
            out.snooze_wake_at = Some(until_ms);
            if until_ms <= now_ms {
                out.wake_due = true;
            } else {
                push_dl(until_ms);
            }
        }

        // 3. Auto-settle by idle days
        if !pr_settle_ready
            && !is_busy
            && let Some(due) = self.idle_settle_due_at(cfg)
        {
            out.auto_settle_days_at = Some(due);
            if due <= now_ms {
                out.days_settle_due = !(cfg.keep_open_prs && pending_open_pr);
            } else {
                push_dl(due);
            }
        }

        // 4. Headless idle unload eligibility
        let unload = self.unload_eligibility(rt, cfg, now_ms);
        if let UnloadEligibility::DeferredUntil(due) = unload {
            push_dl(due);
        }
        out.unload = Some(unload);
        out
    }

    /// Canonical Read Model Projection (`SessionAggregate` + `LiveRuntime` -> `SessionView`).
    /// Never re-parses legacy flat DTO booleans.
    pub fn project(
        &self,
        rt: &LiveRuntime,
        tracked_prs: Option<Vec<TrackedPr>>,
        now_ms: i64,
    ) -> SessionView {
        // Resolve own activity from live panes when present; fallback to persisted state when dormant or empty.
        let (own_obs_opt, own_act): (Option<&PaneObservation>, &ActivityState) =
            if !self.is_dormant() {
                if let Some(pane) = rt.highest_pane() {
                    (Some(pane), &pane.activity)
                } else {
                    (None, &self.activity.state)
                }
            } else {
                (None, &self.activity.state)
            };

        let own_kind = own_act.kind();
        let own_prio = own_kind.severity();
        let child_kind = ActivityKind::from_wire(&rt.children.highest_status);
        let child_prio = child_kind.severity();

        let (
            effective_kind,
            status_kind,
            status_msg,
            status_progress,
            attention_source,
            best_child,
        ) = if child_prio > own_prio {
            let bc = find_highest_child(&rt.children.items, &rt.recent_failed_children);
            let src = if child_kind.is_attention_state() {
                "child"
            } else {
                "none"
            };
            (
                child_kind,
                rt.children.highest_status_kind.clone(),
                rt.children.highest_status_msg.clone(),
                bc.and_then(|c| c.status_progress),
                src,
                bc,
            )
        } else {
            let src = if own_kind.is_attention_state() {
                "self"
            } else {
                "none"
            };
            (
                own_kind,
                own_act.status_kind().map(str::to_string),
                own_act.status_msg().map(str::to_string),
                own_act.status_progress(),
                src,
                None,
            )
        };

        // If `Working -> Idle | Completed | PlanReady` hysteresis is still active in persisted state,
        // promote any lower-severity state cleanly to `Working` so `isWorkingEffective` and activity match.
        // Keep `own_activity` anchored to the parent's own panes while letting `awaiting_children_since`
        // promote `effective_activity` and `is_working_effective` to the Working shelf.
        let is_own_working = self.is_own_working_effective(rt);
        let is_awaiting_children = self.is_awaiting_children_active(rt);
        let is_working_effective = self.is_working_effective(rt, now_ms);
        let resolved_own_kind =
            if is_own_working && own_kind.severity() < ActivityKind::Working.severity() {
                ActivityKind::Working
            } else {
                own_kind
            };
        let resolved_effective_kind = if is_working_effective
            && effective_kind.severity() < ActivityKind::Working.severity()
        {
            ActivityKind::Working
        } else {
            effective_kind
        };

        let activity_candidate = if resolved_effective_kind.is_attention_state() {
            let since_ms = if attention_source == "child" {
                best_child.and_then(|c| c.changed_at)
            } else {
                own_obs_opt.map_or(Some(self.last_activity_at), |p| p.since_ms)
            };
            Some(SessionAttention {
                kind: resolved_effective_kind.as_wire().to_string(),
                source: attention_source.to_string(),
                urgency_rank: resolved_effective_kind.severity(),
                elevates_in_active: true,
                since_ms,
                message: status_msg.clone(),
                child_address: best_child.map(|c| c.address.clone()),
            })
        } else {
            None
        };

        // Rule 1A + Escalation asymmetry:
        // Only `TimerExpired` generates a standalone `"woke"` attention signal when not working.
        // `Escalated` never appears standalone (covered by Blocked/Failed above, auto-clears when resolved).
        let wake_candidate = self.attention.wake.as_ref().and_then(|w| {
            if matches!(w.origin, WakeOrigin::TimerExpired { .. }) && !is_working_effective {
                Some(SessionAttention {
                    kind: "woke".to_string(),
                    source: "snooze".to_string(),
                    urgency_rank: 3,
                    elevates_in_active: true,
                    since_ms: Some(w.woke_at_ms),
                    message: None,
                    child_address: None,
                })
            } else {
                None
            }
        });

        let primary_attention = match &self.shelf {
            Shelf::Archived { .. } | Shelf::Settled { .. } | Shelf::Snoozed { .. } => None,
            Shelf::Active { .. } | Shelf::Pinned { .. } => {
                match (activity_candidate, wake_candidate) {
                    (Some(act), Some(wk)) => {
                        if act.urgency_rank >= wk.urgency_rank {
                            Some(act)
                        } else {
                            Some(wk)
                        }
                    }
                    (Some(act), None) => Some(act),
                    (None, Some(wk)) => Some(wk),
                    (None, None) => None,
                }
            }
        };

        let own_busy = own_kind.is_busy_for_archive() || rt.has_busy_pane;
        let active_child_count = rt.children.working + rt.children.attention;
        let any_busy = own_busy || active_child_count > 0;
        let can_unload_or_archive = !own_busy && rt.children.total == 0;
        let archive_blocked_reason = if own_busy {
            Some("self_busy".to_string())
        } else if rt.children.attention > 0 {
            Some("child_attention".to_string())
        } else if rt.children.working > 0 {
            Some("child_working".to_string())
        } else if rt.children.total > 0 {
            Some("children_active".to_string())
        } else {
            None
        };

        let guards = SessionGuards {
            can_archive: can_unload_or_archive,
            can_auto_unload: can_unload_or_archive,
            can_auto_settle: !any_busy && !rt.has_pending_child_failure,
            archive_blocked_reason,
            settle_needs_cascade_confirm: active_child_count > 0,
            active_child_count,
        };

        let (
            pinned_at,
            settled_at,
            settled_reason,
            settled_while_working,
            snoozed_at,
            snoozed_until,
            archived_at,
        ) = match &self.shelf {
            Shelf::Active { .. } => (None, None, None, false, None, None, None),
            Shelf::Pinned { pinned_at } => (Some(*pinned_at), None, None, false, None, None, None),
            Shelf::Settled {
                settled_at,
                reason,
                anchor,
                ..
            } => (
                None,
                Some(*settled_at),
                Some(reason.clone()),
                anchor.is_some(),
                None,
                None,
                None,
            ),
            Shelf::Snoozed {
                snoozed_at,
                until_ms,
                anchor,
                ..
            } => (
                None,
                None,
                None,
                anchor.is_some(),
                Some(*snoozed_at),
                Some(*until_ms),
                None,
            ),
            Shelf::Archived {
                archived_at,
                settled_at,
            } => (
                None,
                Some(*settled_at),
                Some("manual".to_string()),
                false,
                None,
                None,
                Some(*archived_at),
            ),
        };

        let working_since = if is_own_working {
            self.activity
                .working_since
                .or_else(|| rt.highest_working_since())
        } else if is_awaiting_children {
            self.awaiting_children_since
        } else {
            None
        };

        SessionView {
            id: self.id.clone(),
            space_id: self.space_id.clone(),
            machine: None,
            revision: self.revision,
            live_epoch: rt.live_epoch,
            title: self.title.clone(),
            title_source: self.title_source.clone(),
            jsonl_title: self.jsonl_title.clone(),
            shelf: self.shelf.as_wire().to_string(),
            residency: if self.dormancy.is_unloaded() {
                "unloaded".to_string()
            } else {
                "live".to_string()
            },
            pinned_at,
            settled_at,
            settled_reason,
            settled_while_working,
            snoozed_at,
            snoozed_until,
            archived_at,
            unloaded_at: self.dormancy.unloaded_at(),
            snapshot: self.snapshot.as_ref().map(|snap| {
                let mut light = snap.clone();
                light.preview_lines.clear();
                light.secondary_panes.clear();
                light.pane_layout = None;
                light
            }),
            own_activity: resolved_own_kind.as_wire().to_string(),
            effective_activity: resolved_effective_kind.as_wire().to_string(),
            is_working_effective,
            has_busy_pane: rt.has_busy_pane || own_busy,
            status_kind,
            status_msg,
            status_progress,
            working_since,
            working_left_at: self.activity.working_left_at,
            awaiting_children_since: is_awaiting_children
                .then_some(self.awaiting_children_since)
                .flatten(),
            wake: self.attention.wake.as_ref().map(WakeSignal::to_view),
            unread: self.attention.unread,
            seen_turn: self.attention.seen_turn,
            last_turn: self.attention.last_turn,
            turn_starts: self.attention.turn_starts,
            primary_attention,
            last_known_agent: self.last_known_agent.clone(),
            live_agent: self.transcript.agent.clone(),
            transcript_id: self.transcript.transcript_id.clone(),
            transcript_file: self.transcript.transcript_file.clone(),
            agent_started_at_ms: self.transcript.started_at_ms,
            created_at: self.created_at,
            updated_at: self.updated_at,
            last_activity_at: self.last_activity_at,
            children: rt.children.clone(),
            recent_failed_children: rt.recent_failed_children.clone(),
            detached_from_tab: rt.detached_from_tab.clone(),
            detached_terminal: rt.detached_terminal.clone(),
            guards,
            tracked_prs: tracked_prs.map(bound_tracked_prs),
            handoff_lineage: self.handoff_lineage.clone(),
            handoff_banner: self.handoff_banner.clone(),
        }
    }

    /// Test-only helper to seed wake state cleanly.
    #[cfg(test)]
    pub fn with_wake_for_test(mut self, wake: Option<WakeSignal>) -> Self {
        if let Some(ref w) = wake {
            self.attention.next_wake_seq = self.attention.next_wake_seq.max(w.seq + 1);
            self.shelf.activate(w.woke_at_ms);
        }
        self.attention.wake = wake;
        self
    }

    #[cfg(test)]
    pub fn with_shelf_for_test(mut self, shelf: Shelf) -> Self {
        if !matches!(shelf, Shelf::Active { .. }) {
            self.attention.wake = None;
        }
        self.shelf = shelf;
        self
    }

    #[cfg(test)]
    pub fn with_activity_for_test(mut self, activity: ActivityState) -> Self {
        self.activity.working_since = activity.working_since();
        self.activity.state = activity;
        self
    }

    #[cfg(test)]
    pub fn with_dormancy_for_test(mut self, dormancy: Dormancy) -> Self {
        self.dormancy = dormancy;
        self
    }

    #[cfg(test)]
    pub fn with_snapshot_for_test(mut self, snapshot: Option<SessionSnapshot>) -> Self {
        self.snapshot = snapshot;
        self
    }

    #[cfg(test)]
    pub fn with_unread_for_test(mut self, unread: bool, seen_turn: i64, last_turn: i64) -> Self {
        self.attention.unread = unread;
        self.attention.seen_turn = seen_turn;
        self.attention.last_turn = last_turn;
        self
    }
}

fn find_highest_child<'a>(
    items: &'a [ChildAgentView],
    recent_failed: &'a [ChildAgentView],
) -> Option<&'a ChildAgentView> {
    items
        .iter()
        .chain(recent_failed.iter())
        .max_by_key(|c| activity_severity(&c.status))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SessionEffect {
    FinishedWorking,
    AutoUnload { force: bool },
}

#[derive(Clone, Debug)]
pub struct TransitionCtx {
    pub now_ms: i64,
    pub working_hysteresis_ms: i64,
    pub snooze_wake_policy: SnoozeWakePolicy,
    pub auto_await_children: bool,
}

#[derive(Clone, Debug)]
pub struct TransitionOutcome {
    pub next: SessionAggregate,
    pub changed: bool,
    pub effects: Vec<SessionEffect>,
}

/// Persisted live transcript claim resolved for hookless/live agents.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LiveTranscriptClaim {
    pub agent: Option<String>,
    pub transcript_id: Option<String>,
    pub transcript_file: Option<String>,
    pub started_at_ms: Option<i64>,
}

#[derive(Clone, Debug, Default)]
pub struct RuntimeTickInput {
    pub space_id: String,
    pub workspace_folder: Option<String>,
    pub tab_active: bool,
    pub live_activity: Option<ActivityState>,
    /// True whenever at least one live pane in this tab is `Working` (even if another pane is `Failed`/`Blocked`).
    pub has_working_pane: bool,
    pub max_turn: i64,
    /// A terminal in this tab started a new agent turn since the reconciler last observed it.
    pub turn_started: bool,
    pub has_live_term: bool,
    pub has_dormant_pane: bool,
    pub has_keep_dormant: bool,
    pub all_panes_detached: bool,
    pub recovered_snapshot: Option<SessionSnapshot>,
    pub desired_title: Option<(String, String)>,
    pub last_seen_tab_name: Option<String>,
    pub clear_jsonl_title: bool,
    pub last_known_agent: Option<String>,
    pub live_claim: Option<LiveTranscriptClaim>,
    pub clear_live_claim: bool,
    pub has_active_children: bool,
    pub terminals_ready: bool,
    pub has_working_children: bool,
    pub has_attention_children: bool,
    pub has_new_unsettled_child: bool,
    pub child_failed: bool,
    pub ratcheted_child_baseline: Option<BTreeMap<String, String>>,
}

#[derive(Clone, Debug)]
pub enum SessionEvent {
    Pin {
        pinned: bool,
    },
    Settle {
        settled: bool,
        reason: Option<String>,
        live_activity: Option<ActivityState>,
        live_turn: Option<i64>,
        children_active: bool,
        child_baseline: BTreeMap<String, String>,
    },
    Snooze {
        until_ms: i64,
        auto_unload_if_idle: bool,
        live_activity: Option<ActivityState>,
        live_turn: Option<i64>,
        children_active: bool,
        child_baseline: BTreeMap<String, String>,
    },
    Wake,
    DismissWoke,
    AwaitChildren {
        awaiting: bool,
        live_activity: Option<ActivityState>,
        has_working_children: bool,
        has_attention_or_failed_children: bool,
    },
    MarkUnread {
        unread: bool,
    },
    MarkSeen {
        seen_turn: i64,
    },
    /// The user has the thread in front: its idle window starts again, but it did nothing itself, so
    /// `last_activity_at` stays.
    InFront,
    Rename {
        title: Option<String>,
        synced_tab_name: Option<String>,
    },
    Archive {
        archived: bool,
        live_activity: Option<ActivityState>,
        /// Any pane is busy. `live_activity` is only the most severe pane, so a failed pane hides a busy one there.
        has_busy_pane: bool,
        has_live_children: bool,
    },
    Unload {
        snapshot: SessionSnapshot,
        force: bool,
        live_activity: Option<ActivityState>,
        /// Any pane is busy, see `Archive`.
        has_busy_pane: bool,
        has_live_children: bool,
    },
    CompoundResume {
        unsettle: bool,
        unarchive: bool,
        wake: bool,
        pin: bool,
        preserve_woke: bool,
        snooze_expired: bool,
        space_id: Option<String>,
        fallback_snapshot: Option<SessionSnapshot>,
        sync_resolved_snapshot: bool,
        home_cwd: String,
        extra_panes: Vec<SecondaryPaneSnapshot>,
    },
    SyncAlreadyLiveResume {
        space_id: Option<String>,
        snooze_expired: bool,
        unarchive: bool,
        unsettle: bool,
        wake: bool,
        pin: bool,
        has_live_term: bool,
    },
    RestoreDormant {
        space_id: Option<String>,
        unarchive: bool,
        snapshot: SessionSnapshot,
        ensure_dormant: bool,
    },
    PromoteDormantTranscript {
        pending_transcript_id: String,
        resolved_root_id: Option<String>,
        title_if_auto: Option<String>,
    },
    SetLiveTranscriptClaim {
        agent: String,
        transcript_id: Option<String>,
        transcript_file: Option<String>,
        started_at_ms: Option<i64>,
        session_discovery_checked_at: Option<i64>,
    },
    SnoozeExpired {
        will_auto_resume: bool,
    },
    AutoSettle {
        reason: String,
    },
    CleanupArchive,
    EnrichTitle {
        jsonl_title: Option<String>,
        clear_jsonl_title: bool,
        title: Option<String>,
        jsonl_title_checked_at: i64,
        session_discovery_checked_at: Option<i64>,
    },
    /// A pane left the tab with its terminal and other panes stay. `live_activity` and `max_turn`
    /// are what the remaining panes show. `title_without_pane` is set if the title and transcript
    /// of the session came from the pane that left, and replaces a title the user did not set.
    PaneMovedAway {
        live_activity: ActivityState,
        max_turn: i64,
        title_without_pane: Option<String>,
    },
    SetHandoffMeta {
        handoff_lineage: Option<Option<HandoffLineage>>,
        handoff_banner: Option<Option<HandoffBanner>>,
    },
    DismissHandoffBanner,
    RuntimeTick(Box<RuntimeTickInput>),
}

pub fn validate_compound_resume_flags(
    pin: Option<bool>,
    settle: Option<bool>,
    is_snooze: bool,
    archive: Option<bool>,
    resume_if_unloaded: Option<bool>,
) -> Result<(), DomainError> {
    if resume_if_unloaded == Some(true)
        && (pin == Some(false) || settle == Some(true) || is_snooze || archive == Some(true))
    {
        return Err(DomainError::InvalidInput(
            "resume_if_unloaded=true conflicts with non-resuming shelf transition".into(),
        ));
    }
    Ok(())
}

fn fields_semantically_equal(a: &SessionAggregate, b: &SessionAggregate) -> bool {
    a.id == b.id
        && a.space_id == b.space_id
        && a.workspace_folder == b.workspace_folder
        && a.title == b.title
        && a.title_source == b.title_source
        && a.last_seen_tab_name == b.last_seen_tab_name
        && a.jsonl_title == b.jsonl_title
        && a.enrichment == b.enrichment
        && a.last_activity_at == b.last_activity_at
        && a.shelf == b.shelf
        && a.dormancy == b.dormancy
        && a.awaiting_children_since == b.awaiting_children_since
        && a.activity == b.activity
        && a.attention == b.attention
        && a.snapshot == b.snapshot
        && a.last_known_agent == b.last_known_agent
        && a.transcript == b.transcript
        && a.handoff_lineage == b.handoff_lineage
        && a.handoff_banner == b.handoff_banner
}

pub fn merge_resume_snapshot(
    tab_id: &str,
    existing: Option<&SessionSnapshot>,
    fallback: Option<&SessionSnapshot>,
    title_fallback: &str,
    home_cwd: &str,
    now_ms: i64,
    extra_panes: Vec<SecondaryPaneSnapshot>,
) -> SessionSnapshot {
    let mut snap = existing.cloned().unwrap_or_else(|| SessionSnapshot {
        tab_id: tab_id.to_string(),
        agent: "shell".to_string(),
        machine: None,
        transcript_id: String::new(),
        pending_transcript_id: None,
        transcript_file: String::new(),
        transcript_file_exists: false,
        cwd: String::new(),
        branch: None,
        is_scratch: false,
        title: title_fallback.to_string(),
        preview_lines: Vec::new(),
        captured_at: now_ms,
        secondary_panes: Vec::new(),
        pane_layout: None,
    });
    if let Some(fb) = fallback {
        if snap.cwd.trim().is_empty() && !fb.cwd.trim().is_empty() {
            snap.cwd = fb.cwd.clone();
        }
        if (snap.agent.trim().is_empty() || snap.agent == "shell") && !fb.agent.trim().is_empty() {
            snap.agent = fb.agent.clone();
        }
        if snap.transcript_id.trim().is_empty() && !fb.transcript_id.trim().is_empty() {
            snap.transcript_id = fb.transcript_id.clone();
        }
        if snap
            .pending_transcript_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_none()
            && let Some(psid) = fb
                .pending_transcript_id
                .as_deref()
                .map(str::trim)
                .filter(|s| {
                    !s.is_empty()
                        && *s != snap.transcript_id.trim()
                        && (snap.transcript_id.trim().is_empty()
                            || fb.transcript_id.trim() == snap.transcript_id.trim())
                })
        {
            snap.pending_transcript_id = Some(psid.to_string());
        }
        if snap.transcript_file.trim().is_empty() && !fb.transcript_file.trim().is_empty() {
            snap.transcript_file = fb.transcript_file.clone();
            snap.transcript_file_exists = fb.transcript_file_exists;
        }
        if snap.branch.is_none() && fb.branch.is_some() {
            snap.branch = fb.branch.clone();
        }
        if snap.title.trim().is_empty() && !fb.title.trim().is_empty() {
            snap.title = fb.title.clone();
        }
        if snap.preview_lines.is_empty() && !fb.preview_lines.is_empty() {
            snap.preview_lines = fb.preview_lines.clone();
        }
        if !snap.is_scratch && fb.is_scratch {
            snap.is_scratch = true;
        }
        if snap.secondary_panes.is_empty() && !fb.secondary_panes.is_empty() {
            snap.secondary_panes = fb.secondary_panes.clone();
        }
        if snap.pane_layout.is_none() && fb.pane_layout.is_some() {
            snap.pane_layout = fb.pane_layout.clone();
        }
    }
    if snap.cwd.trim().is_empty() {
        snap.cwd = home_cwd.to_string();
    }
    if snap.agent.trim().is_empty() {
        snap.agent = "shell".to_string();
    }
    if !extra_panes.is_empty() && snap.secondary_panes.is_empty() {
        snap.secondary_panes = extra_panes;
    }
    snap
}

/// Pure, zero-I/O state transition engine for a single `SessionAggregate`.
pub fn apply_event(
    state: &SessionAggregate,
    event: SessionEvent,
    ctx: &TransitionCtx,
) -> Result<TransitionOutcome, DomainError> {
    let mut next = state.clone();
    let mut effects = Vec::new();
    let mut preserve_updated_at = false;
    let now = ctx.now_ms;

    match event {
        SessionEvent::Pin { pinned } => {
            if pinned {
                next.shelf = Shelf::Pinned { pinned_at: now };
                next.awaiting_children_since = None;
                next.attention.clear_wake();
            } else if matches!(state.shelf, Shelf::Pinned { .. }) {
                next.shelf.activate(now);
                next.attention.clear_wake();
            }
        }
        SessionEvent::Settle {
            settled,
            reason,
            live_activity,
            live_turn,
            children_active,
            child_baseline,
        } => {
            if settled {
                if let Some(act) = live_activity
                    && !matches!(act, ActivityState::Idle)
                {
                    next.activity.working_since = act.working_since();
                    next.activity.state = act;
                    next.activity.working_left_at = None;
                }
                if let Some(turn) = live_turn
                    && turn > next.attention.last_turn
                {
                    next.attention.last_turn = turn;
                }
                let anchor = next
                    .activity
                    .state
                    .active_anchor()
                    .or_else(|| children_active.then_some(SettledActiveAnchor::ChildWorking));
                next.shelf = Shelf::Settled {
                    settled_at: now,
                    reason: reason
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or_else(|| "manual".to_string()),
                    anchor,
                    child_baseline,
                };
                next.awaiting_children_since = None;
                next.attention.clear_wake();
                next.attention.unread = false;
                next.attention.seen_turn = next.attention.seen_turn.max(next.attention.last_turn);
            } else if matches!(state.shelf, Shelf::Settled { .. })
                || (matches!(state.shelf, Shelf::Active { .. }) && state.attention.wake.is_some())
            {
                next.shelf.activate(now);
                next.attention.clear_wake();
            }
        }
        SessionEvent::Snooze {
            until_ms,
            auto_unload_if_idle,
            live_activity,
            live_turn,
            children_active,
            child_baseline,
        } => {
            if let Some(act) = live_activity
                && !matches!(act, ActivityState::Idle)
            {
                next.activity.working_since = act.working_since();
                next.activity.state = act;
                next.activity.working_left_at = None;
            }
            if let Some(turn) = live_turn
                && turn > next.attention.last_turn
            {
                next.attention.last_turn = turn;
            }
            let anchor = next
                .activity
                .state
                .snooze_anchor()
                .or_else(|| children_active.then_some(SettledActiveAnchor::ChildWorking));
            next.shelf = Shelf::Snoozed {
                snoozed_at: now,
                until_ms,
                anchor,
                child_baseline,
            };
            next.awaiting_children_since = None;
            next.attention.clear_wake();
            if auto_unload_if_idle {
                effects.push(SessionEffect::AutoUnload { force: false });
            }
        }
        SessionEvent::Wake => match state.shelf {
            Shelf::Snoozed { .. } | Shelf::Settled { .. } => {
                next.shelf.activate(now);
                next.awaiting_children_since = None;
                next.attention.clear_wake();
            }
            Shelf::Active { .. } if state.attention.wake.is_some() => {
                next.attention.clear_wake();
            }
            Shelf::Active { .. } | Shelf::Pinned { .. } | Shelf::Archived { .. } => {}
        },
        SessionEvent::DismissWoke => {
            if matches!(state.shelf, Shelf::Active { .. }) && state.attention.wake.is_some() {
                next.attention.clear_wake();
            }
        }
        SessionEvent::AwaitChildren {
            awaiting,
            live_activity,
            has_working_children,
            has_attention_or_failed_children,
        } => {
            if !awaiting {
                next.awaiting_children_since = None;
            } else {
                next.try_await_children(
                    now,
                    live_activity.as_ref(),
                    has_working_children,
                    has_attention_or_failed_children,
                );
            }
        }
        SessionEvent::MarkUnread { unread } => {
            next.attention.unread = unread;
            if !unread {
                next.attention.seen_turn = next.attention.seen_turn.max(next.attention.last_turn);
            }
        }
        SessionEvent::InFront => {
            preserve_updated_at = true;
            if let Shelf::Active { activated_at } = &mut next.shelf {
                *activated_at = now;
            }
        }
        SessionEvent::MarkSeen { seen_turn } => {
            preserve_updated_at = true;
            let target_seen = seen_turn.max(state.attention.last_turn);
            if !state.attention.unread && state.attention.seen_turn >= target_seen {
                return Ok(TransitionOutcome {
                    next: state.clone(),
                    changed: false,
                    effects,
                });
            }
            next.attention.unread = false;
            next.attention.seen_turn = target_seen;
        }
        SessionEvent::Rename {
            title,
            synced_tab_name,
        } => {
            if let Some(clean) = title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                next.title = clean.to_string();
                next.title_source = "manual".to_string();
            } else {
                next.title_source = "auto".to_string();
            }
            if let Some(st_name) = synced_tab_name {
                next.last_seen_tab_name = st_name;
            }
        }
        SessionEvent::Archive {
            archived,
            live_activity,
            has_busy_pane,
            has_live_children,
        } => {
            if archived {
                if let Some(act) = live_activity {
                    next.activity.working_since = act.working_since();
                    next.activity.state = act;
                    next.activity.working_left_at = None;
                }
                if has_busy_pane || next.activity.state.is_busy_for_archive() || has_live_children {
                    return Err(DomainError::SessionBusy);
                }
                let preserved_settled = match state.shelf {
                    Shelf::Settled { settled_at, .. } | Shelf::Archived { settled_at, .. } => {
                        settled_at
                    }
                    _ => now,
                };
                next.shelf = Shelf::Archived {
                    archived_at: now,
                    settled_at: preserved_settled,
                };
                next.awaiting_children_since = None;
                next.attention.clear_wake();
                next.activity.working_since = None;
                next.activity.working_left_at = None;
                next.attention.unread = false;
                next.attention.seen_turn = next.attention.seen_turn.max(next.attention.last_turn);
                if !state.dormancy.is_unloaded() {
                    effects.push(SessionEffect::AutoUnload { force: true });
                }
            } else if matches!(state.shelf, Shelf::Archived { .. }) {
                next.shelf.activate(now);
                next.attention.clear_wake();
            }
        }
        SessionEvent::Unload {
            snapshot,
            force,
            live_activity,
            has_busy_pane,
            has_live_children,
        } => {
            let eff_activity = live_activity.as_ref().unwrap_or(&state.activity.state);
            if has_live_children
                || (!force && (has_busy_pane || eff_activity.is_busy_for_archive()))
            {
                return Ok(TransitionOutcome {
                    next: state.clone(),
                    changed: false,
                    effects,
                });
            }
            if let Some(la) = live_activity {
                next.activity.state = la;
            }
            if !snapshot.agent.is_empty() && snapshot.agent != "shell" {
                next.last_known_agent = Some(snapshot.agent.clone());
            } else if snapshot.agent == "shell" {
                next.last_known_agent = None;
            }
            next.snapshot = Some(snapshot);
            next.awaiting_children_since = None;
            next.activity.working_since = None;
            next.activity.working_left_at = None;
            next.transcript = AgentTranscript::default();
            next.dormancy = Dormancy::Dormant { unloaded_at: now };
        }
        SessionEvent::CompoundResume {
            unsettle,
            unarchive,
            wake,
            pin,
            preserve_woke,
            snooze_expired,
            space_id,
            fallback_snapshot,
            sync_resolved_snapshot,
            home_cwd,
            extra_panes,
        } => {
            if snooze_expired
                && matches!(next.shelf, Shelf::Snoozed { until_ms, .. } if until_ms <= now)
                && let Shelf::Snoozed {
                    snoozed_at,
                    until_ms,
                    ..
                } = next.shelf
            {
                next.shelf.activate(now);
                let seq = next.attention.alloc_wake_seq();
                next.attention.wake = Some(WakeSignal {
                    seq,
                    origin: WakeOrigin::TimerExpired {
                        snoozed_at,
                        until_ms,
                    },
                    woke_at_ms: now,
                    awaiting_restore_settle: true,
                    restore_grace_until_ms: Some(now.saturating_add(RESUME_RESTORE_WOKE_GRACE_MS)),
                });
            }
            if sync_resolved_snapshot
                && let (Some(cur_snap), Some(fb)) = (&mut next.snapshot, &fallback_snapshot)
            {
                cur_snap.pending_transcript_id = fb.pending_transcript_id.clone();
                if fb.agent == "agy"
                    && !fb.transcript_id.trim().is_empty()
                    && cur_snap.transcript_id != fb.transcript_id
                {
                    cur_snap.transcript_id = fb.transcript_id.clone();
                    cur_snap.transcript_file = fb.transcript_file.clone();
                    cur_snap.transcript_file_exists = fb.transcript_file_exists;
                }
                for (cur_sec, new_sec) in cur_snap
                    .secondary_panes
                    .iter_mut()
                    .zip(fb.secondary_panes.iter())
                {
                    cur_sec.pending_transcript_id = new_sec.pending_transcript_id.clone();
                    if new_sec.agent == "agy"
                        && !new_sec.transcript_id.trim().is_empty()
                        && cur_sec.transcript_id != new_sec.transcript_id
                    {
                        cur_sec.transcript_id = new_sec.transcript_id.clone();
                        cur_sec.transcript_file = new_sec.transcript_file.clone();
                        cur_sec.transcript_file_exists = new_sec.transcript_file_exists;
                    }
                }
            }
            apply_compound_resume_into(
                &mut next,
                now,
                unsettle,
                unarchive,
                wake,
                pin,
                preserve_woke,
                space_id,
                fallback_snapshot.as_ref(),
                &home_cwd,
                extra_panes,
            );
        }
        SessionEvent::SyncAlreadyLiveResume {
            space_id,
            snooze_expired,
            unarchive,
            unsettle,
            wake,
            pin,
            has_live_term,
        } => {
            if let Some(sid) = space_id
                && !sid.trim().is_empty()
                && next.space_id != sid
            {
                next.space_id = sid;
            }
            if snooze_expired
                && matches!(next.shelf, Shelf::Snoozed { until_ms, .. } if until_ms <= now)
                && let Shelf::Snoozed {
                    snoozed_at,
                    until_ms,
                    ..
                } = next.shelf
            {
                next.shelf.activate(now);
                let seq = next.attention.alloc_wake_seq();
                next.attention.wake = Some(WakeSignal {
                    seq,
                    origin: WakeOrigin::TimerExpired {
                        snoozed_at,
                        until_ms,
                    },
                    woke_at_ms: now,
                    awaiting_restore_settle: true,
                    restore_grace_until_ms: Some(now.saturating_add(RESUME_RESTORE_WOKE_GRACE_MS)),
                });
            }
            if unarchive && matches!(next.shelf, Shelf::Archived { .. }) {
                next.shelf.activate(now);
                next.attention.clear_wake();
            }
            if unsettle && matches!(next.shelf, Shelf::Settled { .. }) {
                next.shelf.activate(now);
                next.attention.clear_wake();
                next.attention.unread = false;
                next.attention.seen_turn = next.attention.seen_turn.max(next.attention.last_turn);
            }
            if wake && !snooze_expired {
                match next.shelf {
                    Shelf::Snoozed { .. } | Shelf::Settled { .. } => {
                        next.shelf.activate(now);
                        next.attention.clear_wake();
                    }
                    Shelf::Active { .. } if next.attention.wake.is_some() => {
                        next.attention.clear_wake();
                    }
                    Shelf::Active { .. } | Shelf::Pinned { .. } | Shelf::Archived { .. } => {}
                }
            }
            if pin && !matches!(next.shelf, Shelf::Pinned { .. }) {
                next.shelf = Shelf::Pinned { pinned_at: now };
                next.awaiting_children_since = None;
                next.attention.clear_wake();
            }
            if has_live_term && next.dormancy.is_unloaded() {
                next.dormancy = Dormancy::Live;
            }
        }
        SessionEvent::RestoreDormant {
            space_id,
            unarchive,
            snapshot,
            ensure_dormant,
        } => {
            if let Some(sid) = space_id
                && !sid.trim().is_empty()
                && next.space_id != sid
            {
                next.space_id = sid;
            }
            if unarchive && matches!(next.shelf, Shelf::Archived { .. }) {
                next.shelf.activate(now);
                next.attention.clear_wake();
            }
            if ensure_dormant || !next.dormancy.is_unloaded() {
                if !snapshot.agent.is_empty() && snapshot.agent != "shell" {
                    next.last_known_agent = Some(snapshot.agent.clone());
                } else if snapshot.agent == "shell" {
                    next.last_known_agent = None;
                }
                next.snapshot = Some(snapshot);
                next.awaiting_children_since = None;
                next.activity.working_since = None;
                next.activity.working_left_at = None;
                next.transcript = AgentTranscript::default();
                next.dormancy = Dormancy::Dormant { unloaded_at: now };
            }
        }
        SessionEvent::PromoteDormantTranscript {
            pending_transcript_id,
            resolved_root_id,
            title_if_auto,
        } => {
            if state.dormancy.is_unloaded()
                && let Some(ref mut snap_mut) = next.snapshot
                && snap_mut.pending_transcript_id.as_deref().map(str::trim)
                    == Some(pending_transcript_id.trim())
            {
                if let Some(root_id) = resolved_root_id {
                    snap_mut.transcript_id = root_id.clone();
                    snap_mut.transcript_file.clear();
                    snap_mut.transcript_file_exists = false;
                    snap_mut.pending_transcript_id = None;
                    if let Some(clean) = title_if_auto
                        && !clean.trim().is_empty()
                        && next.title_source != "manual"
                    {
                        snap_mut.title = clean;
                    }
                    next.transcript = AgentTranscript {
                        agent: Some("agy".to_string()),
                        transcript_id: Some(root_id),
                        transcript_file: None,
                        started_at_ms: next.transcript.started_at_ms,
                    };
                } else {
                    snap_mut.pending_transcript_id = None;
                }
            }
        }
        SessionEvent::SetLiveTranscriptClaim {
            agent,
            transcript_id,
            transcript_file,
            started_at_ms,
            session_discovery_checked_at,
        } => {
            if !state.dormancy.is_unloaded() {
                let next_sid = transcript_id
                    .filter(|s| !s.trim().is_empty())
                    .or_else(|| next.transcript.transcript_id.clone());
                let next_file = if agent == "agy" {
                    None
                } else {
                    transcript_file
                        .filter(|s| !s.trim().is_empty())
                        .or_else(|| next.transcript.transcript_file.clone())
                };
                let next_started = started_at_ms.or(next.transcript.started_at_ms);
                next.transcript = AgentTranscript {
                    agent: Some(agent),
                    transcript_id: next_sid,
                    transcript_file: next_file,
                    started_at_ms: next_started,
                };
                if let Some(sd) = session_discovery_checked_at {
                    next.enrichment.session_discovery_checked_at = sd;
                }
            }
        }
        SessionEvent::SnoozeExpired { will_auto_resume } => {
            if let Shelf::Snoozed {
                snoozed_at,
                until_ms,
                ..
            } = state.shelf
                && until_ms <= now
            {
                next.shelf.activate(now);
                next.awaiting_children_since = None;
                let seq = next.attention.alloc_wake_seq();
                next.attention.wake = Some(WakeSignal {
                    seq,
                    origin: WakeOrigin::TimerExpired {
                        snoozed_at,
                        until_ms,
                    },
                    woke_at_ms: now,
                    awaiting_restore_settle: will_auto_resume,
                    restore_grace_until_ms: will_auto_resume
                        .then_some(now.saturating_add(RESUME_RESTORE_WOKE_GRACE_MS)),
                });
            }
        }
        SessionEvent::AutoSettle { reason } => {
            if matches!(state.shelf, Shelf::Active { .. }) {
                next.shelf = Shelf::Settled {
                    settled_at: now,
                    reason,
                    anchor: state.activity.state.active_anchor(),
                    child_baseline: BTreeMap::new(),
                };
                next.awaiting_children_since = None;
                next.attention.clear_wake();
                next.attention.unread = false;
                next.attention.seen_turn = next.attention.seen_turn.max(next.attention.last_turn);
            }
        }
        SessionEvent::CleanupArchive => {
            if let Shelf::Settled { settled_at, .. } = state.shelf {
                next.shelf = Shelf::Archived {
                    archived_at: now,
                    settled_at,
                };
                next.awaiting_children_since = None;
                next.attention.clear_wake();
                next.activity.working_since = None;
                next.activity.working_left_at = None;
                next.attention.unread = false;
                next.attention.seen_turn = next.attention.seen_turn.max(next.attention.last_turn);
            }
        }
        SessionEvent::EnrichTitle {
            jsonl_title,
            clear_jsonl_title,
            title,
            jsonl_title_checked_at,
            session_discovery_checked_at,
        } => {
            if state.title_source == "manual" {
                return Ok(TransitionOutcome {
                    next: state.clone(),
                    changed: false,
                    effects,
                });
            }
            if clear_jsonl_title {
                next.jsonl_title.clear();
            } else if let Some(jt) = jsonl_title {
                next.jsonl_title = jt;
            }
            if let Some(t) = title
                && !t.trim().is_empty()
            {
                next.title = t;
            }
            next.enrichment.jsonl_title_checked_at = jsonl_title_checked_at;
            if let Some(sd) = session_discovery_checked_at {
                next.enrichment.session_discovery_checked_at = sd;
            }
        }
        SessionEvent::PaneMovedAway {
            live_activity,
            max_turn,
            title_without_pane,
        } => {
            // Work that goes on elsewhere did not finish here, so there is no transition to report.
            next.activity = PersistedActivity {
                working_since: live_activity.working_since(),
                state: live_activity,
                working_left_at: None,
            };
            next.attention.last_turn = max_turn;
            next.attention.seen_turn = next.attention.seen_turn.min(max_turn);
            if let Some(title) = title_without_pane {
                next.jsonl_title.clear();
                next.enrichment = EnrichmentMeta::default();
                next.last_known_agent = None;
                next.transcript = AgentTranscript::default();
                next.attention.unread = false;
                next.attention.seen_turn = max_turn;
                if next.title_source != "manual" {
                    next.title = title;
                }
            }
        }
        SessionEvent::SetHandoffMeta {
            handoff_lineage,
            handoff_banner,
        } => {
            if let Some(lin) = handoff_lineage {
                next.handoff_lineage = lin;
            }
            if let Some(ban) = handoff_banner {
                next.handoff_banner = ban;
            }
        }
        SessionEvent::DismissHandoffBanner => {
            if let Some(ref mut ban) = next.handoff_banner {
                ban.dismissed = true;
            }
        }
        SessionEvent::RuntimeTick(tick) => {
            if !tick.space_id.is_empty() && next.space_id != tick.space_id {
                next.space_id = tick.space_id;
            }
            if let Some(wf) = tick.workspace_folder {
                let clean = wf.trim();
                if !clean.is_empty() && next.workspace_folder != clean {
                    next.workspace_folder = clean.to_string();
                }
            }
            if let Some(seen) = tick.last_seen_tab_name {
                next.last_seen_tab_name = seen;
            }
            if tick.clear_jsonl_title && !next.jsonl_title.is_empty() {
                next.jsonl_title.clear();
            }
            if let Some((t, src)) = tick.desired_title
                && (src == "manual" || next.title_source != "manual")
                && !t.is_empty()
            {
                next.title = t;
                if !src.is_empty() {
                    next.title_source = src;
                }
            }

            let is_archived = matches!(next.shelf, Shelf::Archived { .. });

            // Dormant pane reconciliation runs first so live agent cleanup sees resumed state.
            if tick.has_live_term && next.dormancy.is_unloaded() {
                next.dormancy = Dormancy::Live;
            } else if !tick.has_live_term && tick.has_dormant_pane {
                let u_at = next.dormancy.unloaded_at().unwrap_or(now);
                if next.snapshot.is_none()
                    && let Some(recov) = tick.recovered_snapshot
                {
                    next.snapshot = Some(recov);
                }
                if (tick.has_keep_dormant && tick.all_panes_detached)
                    || matches!(next.dormancy, Dormancy::Live)
                {
                    next.dormancy = Dormancy::Dormant { unloaded_at: u_at };
                }
            }

            if !next.dormancy.is_unloaded() {
                if let Some(ag) = tick.last_known_agent {
                    let clean = ag.trim();
                    if clean == "shell" {
                        next.last_known_agent = None;
                        next.transcript = AgentTranscript::default();
                    } else if !clean.is_empty() {
                        next.last_known_agent = Some(clean.to_string());
                    }
                }
                if let Some(claim) = tick.live_claim {
                    next.transcript = AgentTranscript {
                        agent: claim.agent,
                        transcript_id: claim.transcript_id,
                        transcript_file: claim.transcript_file,
                        started_at_ms: claim.started_at_ms,
                    };
                } else if tick.clear_live_claim {
                    next.transcript = AgentTranscript::default();
                }
            }

            if !is_archived {
                if tick.turn_started {
                    next.attention.turn_starts = next.attention.turn_starts.saturating_add(1);
                    // turn_started always consumes wake (even during awaiting_restore_settle)
                    next.attention.clear_wake();
                    next.awaiting_children_since = None;
                }

                let mut finished_working = false;
                if let Some(live_act) = tick.live_activity {
                    let any_working_now = tick.has_working_pane || live_act.is_working();
                    let sig_anchor = live_act.active_anchor();
                    if tick.has_working_pane || live_act.blocks_awaiting_children() {
                        next.awaiting_children_since = None;
                    }

                    if let Some(ratchet) = tick.ratcheted_child_baseline {
                        match &mut next.shelf {
                            Shelf::Settled { child_baseline, .. }
                            | Shelf::Snoozed { child_baseline, .. } => {
                                *child_baseline = ratchet;
                            }
                            _ => {}
                        }
                    }

                    // 1. Shelf active anchor / auto-unsettle / OnEscalation snooze wake
                    match next.shelf.clone() {
                        Shelf::Settled {
                            settled_at,
                            anchor,
                            reason,
                            child_baseline,
                        } => {
                            if tick.has_attention_children
                                || tick.child_failed
                                || tick.has_new_unsettled_child
                            {
                                next.shelf.activate(now);
                                next.attention.clear_wake();
                            } else if anchor == Some(SettledActiveAnchor::ChildWorking) {
                                if sig_anchor.is_some() {
                                    next.shelf.activate(now);
                                    next.attention.clear_wake();
                                } else if !tick.has_active_children {
                                    next.shelf = Shelf::Settled {
                                        settled_at,
                                        reason,
                                        anchor: None,
                                        child_baseline,
                                    };
                                }
                            } else if let Some(sig_anc) = sig_anchor {
                                let new_run_after_settle = match (&live_act, anchor) {
                                    (
                                        ActivityState::Working { since_ms, .. },
                                        Some(SettledActiveAnchor::Working),
                                    ) => {
                                        (!next.activity.state.is_working()
                                            && *since_ms > settled_at)
                                            || tick.max_turn > next.attention.last_turn
                                    }
                                    _ => false,
                                };
                                let same_anchor = anchor == Some(sig_anc) && !new_run_after_settle;
                                if !same_anchor {
                                    next.shelf.activate(now);
                                    next.attention.clear_wake();
                                }
                            } else if tick.has_active_children {
                                if anchor.is_some() {
                                    next.shelf = Shelf::Settled {
                                        settled_at,
                                        reason,
                                        anchor: Some(SettledActiveAnchor::ChildWorking),
                                        child_baseline,
                                    };
                                } else {
                                    next.shelf.activate(now);
                                    next.attention.clear_wake();
                                }
                            } else if anchor.is_some() && !any_working_now {
                                next.shelf = Shelf::Settled {
                                    settled_at,
                                    reason,
                                    anchor: None,
                                    child_baseline,
                                };
                            }
                        }
                        Shelf::Snoozed {
                            snoozed_at,
                            until_ms,
                            anchor,
                            child_baseline,
                        } => {
                            let live_snooze_anchor = live_act.snooze_anchor();
                            let parent_new_escalation =
                                live_act.is_escalation() && anchor != live_snooze_anchor;
                            let child_new_escalation =
                                tick.has_attention_children || tick.child_failed;
                            if ctx.snooze_wake_policy == SnoozeWakePolicy::OnEscalation
                                && (parent_new_escalation || child_new_escalation)
                            {
                                let trigger = if tick.has_attention_children {
                                    "child_attention"
                                } else if tick.child_failed {
                                    "child_failed"
                                } else if matches!(live_act, ActivityState::Failed { .. }) {
                                    "self_failed"
                                } else {
                                    "self_blocked"
                                };
                                next.shelf.activate(now);
                                let seq = next.attention.alloc_wake_seq();
                                next.attention.wake = Some(WakeSignal {
                                    seq,
                                    origin: WakeOrigin::Escalated {
                                        trigger: trigger.to_string(),
                                    },
                                    woke_at_ms: now,
                                    awaiting_restore_settle: false,
                                    restore_grace_until_ms: None,
                                });
                            } else {
                                let next_anchor =
                                    if matches!(live_act, ActivityState::Working { .. })
                                        || any_working_now
                                    {
                                        Some(SettledActiveAnchor::Working)
                                    } else if live_snooze_anchor.is_some()
                                        && anchor == live_snooze_anchor
                                    {
                                        live_snooze_anchor
                                    } else if tick.has_active_children && anchor.is_some() {
                                        Some(SettledActiveAnchor::ChildWorking)
                                    } else if matches!(
                                        next.activity.state,
                                        ActivityState::Working { .. }
                                    ) && anchor == Some(SettledActiveAnchor::Working)
                                    {
                                        Some(SettledActiveAnchor::Working)
                                    } else {
                                        None
                                    };
                                if next_anchor != anchor {
                                    next.shelf = Shelf::Snoozed {
                                        snoozed_at,
                                        until_ms,
                                        anchor: next_anchor,
                                        child_baseline,
                                    };
                                }
                            }
                        }
                        Shelf::Active { .. } => {
                            if let Some(mut w) = next.attention.wake.take() {
                                match &w.origin {
                                    WakeOrigin::Escalated { .. } => {
                                        let trigger_still_active = live_act.is_escalation()
                                            || tick.has_attention_children
                                            || tick.child_failed;
                                        // Escalated is strictly ephemeral: clears on trigger resolution or working!
                                        if trigger_still_active
                                            && !any_working_now
                                            && !tick.turn_started
                                        {
                                            next.attention.wake = Some(w);
                                        }
                                    }
                                    WakeOrigin::TimerExpired { .. } => {
                                        if w.awaiting_restore_settle
                                            && (!any_working_now
                                                || w.restore_grace_until_ms
                                                    .is_some_and(|cap| now >= cap))
                                        {
                                            w.awaiting_restore_settle = false;
                                            w.restore_grace_until_ms = None;
                                        }
                                        // Pure preservation (Rule 1A): Blocked/Failed/Child escalation does NOT consume
                                        // TimerExpired; only Working (post-restore settle) or turn_started does.
                                        let consume_working =
                                            any_working_now && !w.awaiting_restore_settle;
                                        if !consume_working {
                                            next.attention.wake = Some(w);
                                        }
                                    }
                                }
                            }
                        }
                        Shelf::Pinned { .. } | Shelf::Archived { .. } => {}
                    }

                    // 2. Multi-pane aware Hysteresis logic bound to `any_working_now`:
                    // - Working -> Blocked(*) | Failed (when no other pane is working): 0ms hysteresis, NO FinishedWorking, NO unread
                    // - Working -> Idle | Done | PlanReady: apply working_hysteresis_ms
                    // - Multi-pane Working + Failed/Blocked: keep working_since alive for `is_working_effective`!
                    let blocked_or_failed = matches!(
                        live_act,
                        ActivityState::Blocked { .. } | ActivityState::Failed { .. }
                    );
                    if any_working_now {
                        if next.activity.working_since.is_none() {
                            next.activity.working_since = live_act.working_since().or(Some(now));
                        }
                        next.activity.working_left_at = None;
                        if next.attention.unread && !blocked_or_failed {
                            next.attention.unread = false;
                        }
                        // Preserve `since_ms` for Working display if highest is Working
                        next.activity.state = match live_act {
                            ActivityState::Working { progress, msg, .. } => {
                                ActivityState::Working {
                                    since_ms: next.activity.working_since.unwrap_or(now),
                                    progress,
                                    msg,
                                }
                            }
                            other => other,
                        };
                    } else if blocked_or_failed {
                        if next.activity.state != live_act
                            || next.activity.working_left_at.is_some()
                        {
                            next.activity.state = live_act;
                            next.activity.working_since = None;
                            next.activity.working_left_at = None;
                            next.last_activity_at = now;
                        }
                    } else {
                        // Target is Idle | Done | PlanReady and no pane is Working
                        let was_working = next.activity.working_since.is_some()
                            || next.activity.state.is_working();
                        if was_working {
                            let left_at = match next.activity.working_left_at {
                                Some(ts) => ts,
                                None => {
                                    next.activity.working_left_at = Some(now);
                                    now
                                }
                            };
                            if now - left_at >= ctx.working_hysteresis_ms.max(0) {
                                next.activity.state = live_act;
                                next.activity.working_since = None;
                                next.activity.working_left_at = None;
                                next.last_activity_at = now;
                                clear_shelved_anchor_after_working(
                                    &mut next.shelf,
                                    tick.has_active_children,
                                );
                                finished_working = true;
                                if !tick.tab_active
                                    && !matches!(
                                        next.shelf,
                                        Shelf::Settled { .. } | Shelf::Archived { .. }
                                    )
                                {
                                    next.attention.unread = true;
                                }
                            } else {
                                // Still inside hysteresis window: keep effective state as Working!
                                if !next.activity.state.is_working() {
                                    next.activity.state = ActivityState::Working {
                                        since_ms: next.activity.working_since.unwrap_or(now),
                                        progress: None,
                                        msg: None,
                                    };
                                }
                            }
                        } else if next.activity.state != live_act {
                            next.activity.state = live_act;
                            next.activity.working_since = None;
                            next.activity.working_left_at = None;
                            // An agent that ends because its thread sleeps has done nothing new.
                            if !next.dormancy.is_unloaded() {
                                next.last_activity_at = now;
                            }
                            clear_shelved_anchor_after_working(
                                &mut next.shelf,
                                tick.has_active_children,
                            );
                        }
                    }
                }

                let recorded_turn = tick.max_turn > next.attention.last_turn;
                if recorded_turn {
                    next.attention.last_turn = tick.max_turn;
                    next.last_activity_at = now;
                    if tick.tab_active
                        || matches!(next.shelf, Shelf::Settled { .. } | Shelf::Archived { .. })
                    {
                        next.attention.seen_turn = tick.max_turn;
                        next.attention.unread = false;
                    } else if !matches!(
                        next.activity.state,
                        ActivityState::Working { .. }
                            | ActivityState::Blocked { .. }
                            | ActivityState::Failed { .. }
                    ) {
                        next.attention.unread = true;
                    }
                }
                // Only engage on a turn edge so a manual opt-out lasts through the current turn.
                let auto_awaiting = ctx.auto_await_children
                    && (finished_working || recorded_turn)
                    && !tick.has_working_pane
                    && next.try_await_children(
                        now,
                        None,
                        tick.has_working_children,
                        tick.has_attention_children || tick.child_failed,
                    );
                if !auto_awaiting && recorded_turn {
                    next.awaiting_children_since = None;
                }
                // The parent's own work ended either way: refresh its git state now.
                if finished_working {
                    effects.push(SessionEffect::FinishedWorking);
                }
                if next.awaiting_children_since.is_some() {
                    if !matches!(next.shelf, Shelf::Active { .. })
                        || next.dormancy.is_unloaded()
                        || tick.has_attention_children
                        || tick.child_failed
                    {
                        next.awaiting_children_since = None;
                    } else if tick.terminals_ready && !tick.has_working_children {
                        next.awaiting_children_since = None;
                        next.last_activity_at = now;
                        // Sub-agents may have committed into the same worktree: refresh again.
                        effects.push(SessionEffect::FinishedWorking);
                        if !tick.tab_active {
                            next.attention.unread = true;
                        }
                    }
                }
                if (tick.tab_active
                    || matches!(next.shelf, Shelf::Settled { .. } | Shelf::Archived { .. }))
                    && next.attention.unread
                {
                    next.attention.unread = false;
                    next.attention.seen_turn =
                        next.attention.seen_turn.max(next.attention.last_turn);
                }
            } else {
                next.awaiting_children_since = None;
            }
        }
    }

    let changed = !fields_semantically_equal(state, &next);
    if changed {
        if !preserve_updated_at {
            next.updated_at = now;
        }
        next.revision = state.revision.saturating_add(1);
    }

    Ok(TransitionOutcome {
        next,
        changed,
        effects,
    })
}

#[allow(clippy::too_many_arguments)]
fn apply_compound_resume_into(
    next: &mut SessionAggregate,
    now: i64,
    unsettle: bool,
    unarchive: bool,
    wake: bool,
    pin: bool,
    preserve_woke: bool,
    space_id: Option<String>,
    fallback_snapshot: Option<&SessionSnapshot>,
    home_cwd: &str,
    extra_panes: Vec<SecondaryPaneSnapshot>,
) {
    if let Some(sid) = space_id {
        let clean_sid = sid.trim();
        if !clean_sid.is_empty() {
            next.space_id = clean_sid.to_string();
        }
    }

    if pin {
        next.shelf = Shelf::Pinned { pinned_at: now };
        next.attention.clear_wake();
    } else if (unsettle && matches!(next.shelf, Shelf::Settled { .. }))
        || wake
        || matches!(next.shelf, Shelf::Archived { .. })
    {
        if matches!(
            next.shelf,
            Shelf::Snoozed { .. } | Shelf::Settled { .. } | Shelf::Archived { .. }
        ) {
            next.shelf.activate(now);
            next.attention.clear_wake();
        } else if !preserve_woke {
            next.attention.clear_wake();
        }
    }

    let merged = merge_resume_snapshot(
        &next.id,
        next.snapshot.as_ref(),
        fallback_snapshot,
        &next.title,
        home_cwd,
        now,
        extra_panes,
    );
    if !merged.agent.is_empty() && merged.agent != "shell" {
        next.last_known_agent = Some(merged.agent.clone());
        if !merged.transcript_id.trim().is_empty() || !merged.transcript_file.trim().is_empty() {
            next.transcript = AgentTranscript {
                agent: Some(merged.agent.clone()),
                transcript_id: (!merged.transcript_id.trim().is_empty())
                    .then(|| merged.transcript_id.clone()),
                transcript_file: (!merged.transcript_file.trim().is_empty())
                    .then(|| merged.transcript_file.clone()),
                started_at_ms: Some(now),
            };
        } else {
            next.transcript = AgentTranscript {
                agent: None,
                transcript_id: None,
                transcript_file: None,
                started_at_ms: Some(now),
            };
        }
    } else {
        next.last_known_agent = None;
        next.transcript = AgentTranscript::default();
    }
    next.snapshot = Some(merged);
    next.dormancy = Dormancy::Live;
    next.awaiting_children_since = None;
    next.activity = PersistedActivity::default();
    next.last_activity_at = now;
    if unsettle || unarchive {
        next.attention.unread = false;
        next.attention.seen_turn = next.attention.seen_turn.max(next.attention.last_turn);
    }
}

fn clear_shelved_anchor_after_working(shelf: &mut Shelf, has_active_children: bool) {
    let fallback = has_active_children.then_some(SettledActiveAnchor::ChildWorking);
    match shelf {
        Shelf::Settled { anchor, .. } => {
            *anchor = if anchor.is_some() { fallback } else { None };
        }
        Shelf::Snoozed { anchor, .. } if *anchor == Some(SettledActiveAnchor::Working) => {
            *anchor = fallback;
        }
        _ => {}
    }
}

pub fn pick_lead_pane_index<T>(
    panes: &[T],
    get_agent: impl Fn(&T) -> Option<&str>,
    has_sid: impl Fn(&T) -> bool,
) -> usize {
    if panes.is_empty() {
        return 0;
    }
    if let Some((idx, _)) = panes.iter().enumerate().find(|(_, item)| has_sid(item)) {
        return idx;
    }
    if let Some((idx, _)) = panes
        .iter()
        .enumerate()
        .find(|(_, item)| matches!(get_agent(item), Some(a) if !a.is_empty() && a != "shell"))
    {
        return idx;
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx(now_ms: i64) -> TransitionCtx {
        TransitionCtx {
            now_ms,
            working_hysteresis_ms: 2000,
            snooze_wake_policy: SnoozeWakePolicy::Never,
            auto_await_children: false,
        }
    }

    #[test]
    fn semantics_json_parity() {
        let raw = include_str!("../../../protocol/session_semantics.json");
        let parsed: serde_json::Value = serde_json::from_str(raw).unwrap();
        let sev = parsed["activity_severity"].as_object().unwrap();
        for (k, v) in sev {
            assert_eq!(activity_severity(k) as u64, v.as_u64().unwrap(), "key={k}");
        }
        assert_eq!(
            parsed["working_hysteresis_max_ms"].as_i64().unwrap(),
            WORKING_HYSTERESIS_MAX_MS
        );
        assert_eq!(
            parsed["default_working_hysteresis_ms"].as_i64().unwrap(),
            DEFAULT_WORKING_HYSTERESIS_MS
        );
        assert_eq!(
            parsed["resume_restore_woke_grace_ms"].as_i64().unwrap(),
            RESUME_RESTORE_WOKE_GRACE_MS
        );
    }

    #[test]
    fn golden_transitions_and_pending_intents_parity() {
        let raw = include_str!("../../../protocol/session_transitions.golden.json");
        let doc: serde_json::Value = serde_json::from_str(raw).unwrap();

        for case in doc["state_scenarios"].as_array().unwrap() {
            let cid = case["id"].as_str().unwrap();
            let base_now = case["now_ms"].as_i64().unwrap();
            let hyst = case["working_hysteresis_ms"].as_i64().unwrap();
            let swp = SnoozeWakePolicy::from_wire(case["snooze_wake_policy"].as_str());

            let init = &case["initial"];
            let mut s = SessionAggregate::new_default("tab-g", base_now);
            let child_bl: BTreeMap<String, String> = init["child_baseline"]
                .as_object()
                .map(|m| {
                    m.iter()
                        .map(|(k, v)| (k.clone(), v.as_str().unwrap_or("").to_string()))
                        .collect()
                })
                .unwrap_or_default();
            let init_shelf = match init["shelf"].as_str().unwrap() {
                "pinned" => Shelf::Pinned {
                    pinned_at: init["pinned_at"].as_i64().unwrap_or(base_now),
                },
                "settled" => Shelf::Settled {
                    settled_at: init["settled_at"].as_i64().unwrap_or(base_now),
                    reason: init["settled_reason"]
                        .as_str()
                        .unwrap_or("manual")
                        .to_string(),
                    anchor: init["settled_anchor"]
                        .as_str()
                        .and_then(SettledActiveAnchor::from_wire),
                    child_baseline: child_bl,
                },
                "snoozed" => Shelf::Snoozed {
                    snoozed_at: init["snoozed_at"].as_i64().unwrap_or(base_now),
                    until_ms: init["snoozed_until"].as_i64().unwrap_or(base_now + 1000),
                    anchor: init["snoozed_anchor"]
                        .as_str()
                        .and_then(SettledActiveAnchor::from_wire),
                    child_baseline: child_bl,
                },
                "archived" => Shelf::Archived {
                    archived_at: init["archived_at"].as_i64().unwrap_or(base_now),
                    settled_at: init["settled_at"].as_i64().unwrap_or(base_now),
                },
                _ => Shelf::Active {
                    activated_at: init["activated_at"].as_i64().unwrap_or(base_now),
                },
            };
            s = s.with_shelf_for_test(init_shelf);
            if init["dormant"].as_bool().unwrap_or(false) {
                s = s.with_dormancy_for_test(Dormancy::Dormant {
                    unloaded_at: init["unloaded_at"].as_i64().unwrap_or(base_now),
                });
            }
            if let Some(act_obj) = init["activity"].as_object() {
                let st = act_obj["status"].as_str().unwrap_or("idle");
                let act = ActivityState::from_wire(
                    st,
                    None,
                    act_obj.get("msg").and_then(|v| v.as_str()),
                    None,
                    act_obj.get("working_since").and_then(|v| v.as_i64()),
                    base_now,
                );
                s = s.with_activity_for_test(act);
            }
            if let Some(w_obj) = init["wake"].as_object() {
                let origin = if w_obj["origin"].as_str() == Some("escalated") {
                    WakeOrigin::Escalated {
                        trigger: w_obj["trigger"]
                            .as_str()
                            .unwrap_or("self_blocked")
                            .to_string(),
                    }
                } else {
                    WakeOrigin::TimerExpired {
                        snoozed_at: w_obj["snoozed_at"].as_i64().unwrap_or(1000),
                        until_ms: w_obj["until_ms"].as_i64().unwrap_or(5000),
                    }
                };
                s = s.with_wake_for_test(Some(WakeSignal {
                    seq: w_obj["seq"].as_u64().unwrap_or(1),
                    origin,
                    woke_at_ms: w_obj["woke_at_ms"].as_i64().unwrap_or(base_now),
                    awaiting_restore_settle: w_obj
                        .get("awaiting_restore_settle")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false),
                    restore_grace_until_ms: w_obj
                        .get("restore_grace_until_ms")
                        .and_then(|v| v.as_i64()),
                }));
            }
            s = s.with_unread_for_test(
                init["unread"].as_bool().unwrap_or(false),
                init["seen_turn"].as_i64().unwrap_or(0),
                init["last_turn"].as_i64().unwrap_or(0),
            );

            let mut cur_rt = LiveRuntime::default();
            for (step_idx, step) in case["steps"].as_array().unwrap().iter().enumerate() {
                let step_now = step["now_ms"].as_i64().unwrap_or(base_now);
                let step_ctx = TransitionCtx {
                    now_ms: step_now,
                    working_hysteresis_ms: hyst,
                    snooze_wake_policy: swp,
                    auto_await_children: false,
                };
                let ev = match step["action"].as_str().unwrap() {
                    "snooze_expired" => SessionEvent::SnoozeExpired {
                        will_auto_resume: step
                            .get("will_auto_resume")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false),
                    },
                    "dismiss_woke" => SessionEvent::DismissWoke,
                    "settle" => SessionEvent::Settle {
                        settled: true,
                        reason: Some("manual".into()),
                        live_activity: None,
                        live_turn: None,
                        children_active: false,
                        child_baseline: BTreeMap::new(),
                    },
                    "unsettle" => SessionEvent::Settle {
                        settled: false,
                        reason: None,
                        live_activity: None,
                        live_turn: None,
                        children_active: false,
                        child_baseline: BTreeMap::new(),
                    },
                    "mark_seen" => SessionEvent::MarkSeen {
                        seen_turn: step["seen_turn"].as_i64().unwrap_or(0),
                    },
                    "runtime_tick" => {
                        let r = &step["runtime"];
                        let panes: Vec<PaneObservation> = r["panes"]
                            .as_array()
                            .map(|arr| {
                                arr.iter()
                                    .enumerate()
                                    .map(|(i, p)| {
                                        let st = p["status"].as_str().unwrap_or("idle");
                                        let act = ActivityState::from_wire(
                                            st,
                                            None,
                                            p["msg"].as_str(),
                                            None,
                                            Some(step_now),
                                            step_now,
                                        );
                                        PaneObservation {
                                            pane_id: format!("p{i}"),
                                            terminal: Some(format!("t{i}")),
                                            activity: act,
                                            since_ms: Some(step_now),
                                            turn: r["max_turn"].as_i64().unwrap_or(0),
                                            agent: Some("claude".into()),
                                            is_bare_shell: false,
                                        }
                                    })
                                    .collect()
                            })
                            .unwrap_or_default();
                        let children_vec: Vec<ChildAgentView> = r["children"]
                            .as_array()
                            .map(|arr| {
                                arr.iter()
                                    .map(|c| ChildAgentView {
                                        address: c["address"].as_str().unwrap_or("c").to_string(),
                                        status: c["status"].as_str().unwrap_or("idle").to_string(),
                                        ..Default::default()
                                    })
                                    .collect()
                            })
                            .unwrap_or_default();
                        let mut highest_child = "idle".to_string();
                        let mut c_working = 0;
                        let mut c_attn = 0;
                        let mut c_failed = 0;
                        for c in &children_vec {
                            match c.status.as_str() {
                                "working" => c_working += 1,
                                "pending_approval" | "awaiting_input" => c_attn += 1,
                                "failed" => c_failed += 1,
                                _ => {}
                            }
                            if activity_severity(&c.status) > activity_severity(&highest_child) {
                                highest_child = c.status.clone();
                            }
                        }
                        let rollup = ChildrenRollup {
                            total: children_vec.len(),
                            working: c_working,
                            attention: c_attn,
                            failed: c_failed,
                            highest_status: highest_child,
                            has_active: c_working > 0 || c_attn > 0,
                            items: children_vec,
                            ..Default::default()
                        };
                        cur_rt = LiveRuntime::from_panes_and_children(
                            panes,
                            rollup,
                            Vec::new(),
                            c_failed > 0,
                            None,
                            1,
                        );
                        let highest_act = cur_rt
                            .highest_pane_activity()
                            .cloned()
                            .unwrap_or(ActivityState::Idle);
                        SessionEvent::RuntimeTick(Box::new(RuntimeTickInput {
                            space_id: "sp1".into(),
                            tab_active: false,
                            live_activity: Some(highest_act),
                            has_working_pane: cur_rt.has_working_pane,
                            max_turn: r["max_turn"].as_i64().unwrap_or(0),
                            turn_started: r["turn_started"].as_bool().unwrap_or(false),
                            has_live_term: !cur_rt.panes.is_empty(),
                            has_active_children: cur_rt.children.has_active,
                            has_attention_children: cur_rt.children.attention > 0,
                            child_failed: cur_rt.has_pending_child_failure,
                            ..Default::default()
                        }))
                    }
                    other => panic!("unknown step action {other}"),
                };
                // Skip exact single-step timing only if awaiting hysteresis step needs time advance
                let out = apply_event(&s, ev, &step_ctx).unwrap();
                s = out.next;
                let view = s.project(&cur_rt, None, step_now);
                let exp = &step["expected"];
                if let Some(sh) = exp["shelf"].as_str() {
                    assert_eq!(view.shelf, sh, "{cid} step {step_idx} shelf");
                }
                if let Some(ea) = exp["effective_activity"].as_str() {
                    assert_eq!(
                        view.effective_activity, ea,
                        "{cid} step {step_idx} effective_activity"
                    );
                }
                if let Some(wp) = exp["wake_present"].as_bool() {
                    assert_eq!(
                        view.wake.is_some(),
                        wp,
                        "{cid} step {step_idx} wake_present"
                    );
                }
                if let Some(pak) = exp.get("primary_attention_kind") {
                    let got = view.primary_attention.as_ref().map(|a| a.kind.as_str());
                    assert_eq!(
                        got,
                        pak.as_str(),
                        "{cid} step {step_idx} primary_attention_kind"
                    );
                }
                if let Some(iwe) = exp["is_working_effective"].as_bool() {
                    assert_eq!(
                        view.is_working_effective, iwe,
                        "{cid} step {step_idx} is_working_effective"
                    );
                }
                if let Some(sc) = exp["settle_needs_cascade_confirm"].as_bool() {
                    assert_eq!(view.guards.settle_needs_cascade_confirm, sc);
                }
                if let Some(ca) = exp["can_archive"].as_bool() {
                    assert_eq!(view.guards.can_archive, ca);
                }
                if let Some(cu) = exp["can_auto_unload"].as_bool() {
                    assert_eq!(view.guards.can_auto_unload, cu);
                }
            }
        }
    }

    fn question() -> ActivityState {
        ActivityState::Blocked {
            kind: BlockedKind::Question,
            progress: None,
            msg: None,
        }
    }

    fn live_tick(live: ActivityState) -> SessionEvent {
        SessionEvent::RuntimeTick(Box::new(RuntimeTickInput {
            space_id: "sp1".into(),
            live_activity: Some(live),
            has_live_term: true,
            terminals_ready: true,
            ..Default::default()
        }))
    }

    #[test]
    fn plan_wait_keeps_its_terminal_like_a_question() {
        let cfg = SessionAutomationPolicy {
            unload_settled: true,
            unload_snoozed: true,
            unload_grace_ms: 10_000,
            ..test_auto_policy(Some(1))
        };
        let now = 10 * 86_400_000;
        for (live, idle) in [
            (ActivityState::PlanReady, false),
            (question(), false),
            (ActivityState::Done, true),
        ] {
            let rt = LiveRuntime::from_panes_and_children(
                vec![PaneObservation {
                    pane_id: "p0".into(),
                    terminal: Some("t0".into()),
                    activity: live.clone(),
                    since_ms: Some(1_000),
                    turn: 1,
                    agent: Some("claude".into()),
                    is_bare_shell: false,
                }],
                ChildrenRollup::default(),
                vec![],
                false,
                None,
                0,
            );
            let active = SessionAggregate::new_default("t", 1_000);
            let guards = active.project(&rt, None, now).guards;
            assert_eq!(guards.can_archive, idle, "{live:?}");
            assert_eq!(guards.can_auto_unload, idle, "{live:?}");
            assert_eq!(guards.can_auto_settle, idle, "{live:?}");
            assert_eq!(
                active
                    .next_deadlines(&rt, false, false, &cfg, None, now)
                    .days_settle_due,
                idle,
                "{live:?}"
            );
            let archive = apply_event(
                &active,
                SessionEvent::Archive {
                    archived: true,
                    live_activity: Some(live.clone()),
                    has_busy_pane: false,
                    has_live_children: false,
                },
                &ctx(now),
            );
            assert_eq!(archive.is_ok(), idle, "{live:?}");

            for shelf in [
                Shelf::Settled {
                    settled_at: 2_000,
                    reason: "manual".into(),
                    anchor: None,
                    child_baseline: BTreeMap::new(),
                },
                Shelf::Snoozed {
                    snoozed_at: 2_000,
                    until_ms: now + 1_000,
                    anchor: None,
                    child_baseline: BTreeMap::new(),
                },
            ] {
                let eligibility = active
                    .clone()
                    .with_shelf_for_test(shelf.clone())
                    .unload_eligibility(&rt, &cfg, now);
                assert_eq!(
                    matches!(eligibility, UnloadEligibility::Due),
                    idle,
                    "{live:?} {shelf:?}"
                );
            }
        }
    }

    #[test]
    fn new_plan_unsettles_and_a_plan_waiting_at_settle_stays_settled() {
        for asks in [ActivityState::PlanReady, question()] {
            let settle = |live: ActivityState| {
                apply_event(
                    &SessionAggregate::new_default("t", 1_000),
                    SessionEvent::Settle {
                        settled: true,
                        reason: Some("manual".into()),
                        live_activity: Some(live),
                        live_turn: None,
                        children_active: false,
                        child_baseline: BTreeMap::new(),
                    },
                    &ctx(2_000),
                )
                .unwrap()
                .next
            };

            let settled = settle(asks.clone());
            assert!(settled.is_settled());
            // The anchor survives a daemon restart.
            let reloaded = SessionAggregate::from_persisted_row(settled.to_persisted_row());
            let held = apply_event(&reloaded, live_tick(asks.clone()), &ctx(3_000)).unwrap();
            assert!(held.next.is_settled(), "{asks:?}");

            let raised = apply_event(
                &settle(ActivityState::Done),
                live_tick(asks.clone()),
                &ctx(3_000),
            )
            .unwrap();
            assert!(!raised.next.is_settled(), "{asks:?}");
        }
    }

    #[test]
    fn new_plan_wakes_a_snoozed_thread_only_on_escalation_policy() {
        for asks in [ActivityState::PlanReady, question()] {
            let snooze = |live: ActivityState| {
                apply_event(
                    &SessionAggregate::new_default("t", 1_000),
                    SessionEvent::Snooze {
                        until_ms: 50_000,
                        auto_unload_if_idle: false,
                        live_activity: Some(live),
                        live_turn: None,
                        children_active: false,
                        child_baseline: BTreeMap::new(),
                    },
                    &ctx(2_000),
                )
                .unwrap()
                .next
            };
            let wake_ctx = |now_ms| TransitionCtx {
                snooze_wake_policy: SnoozeWakePolicy::OnEscalation,
                ..ctx(now_ms)
            };
            let snoozed = snooze(ActivityState::Done);

            let quiet = apply_event(&snoozed, live_tick(asks.clone()), &ctx(3_000)).unwrap();
            assert!(
                matches!(quiet.next.shelf, Shelf::Snoozed { .. }),
                "{asks:?}"
            );

            let known = apply_event(
                &snooze(asks.clone()),
                live_tick(asks.clone()),
                &wake_ctx(3_000),
            )
            .unwrap();
            assert!(
                matches!(known.next.shelf, Shelf::Snoozed { .. }),
                "{asks:?}"
            );

            let woken = apply_event(&snoozed, live_tick(asks.clone()), &wake_ctx(3_000)).unwrap();
            assert!(
                !matches!(woken.next.shelf, Shelf::Snoozed { .. }),
                "{asks:?}"
            );
            let still =
                apply_event(&woken.next, live_tick(asks.clone()), &wake_ctx(4_000)).unwrap();
            assert!(
                matches!(
                    still.next.wake().map(|w| &w.origin),
                    Some(WakeOrigin::Escalated { .. })
                ),
                "{asks:?}"
            );
            let answered = apply_event(
                &still.next,
                live_tick(ActivityState::Done),
                &wake_ctx(5_000),
            )
            .unwrap();
            assert!(answered.next.wake().is_none(), "{asks:?}");
        }
    }

    #[test]
    fn restore_grace_then_idle_tick_transitions_cleanly() {
        let mut s =
            SessionAggregate::new_default("tb-res", 1000).with_wake_for_test(Some(WakeSignal {
                seq: 1,
                origin: WakeOrigin::TimerExpired {
                    snoozed_at: 100,
                    until_ms: 500,
                },
                woke_at_ms: 1000,
                awaiting_restore_settle: true,
                restore_grace_until_ms: Some(16_000),
            }));
        let rt_work = LiveRuntime::from_panes_and_children(
            vec![PaneObservation {
                pane_id: "p0".into(),
                terminal: Some("t0".into()),
                activity: ActivityState::Working {
                    since_ms: 1100,
                    progress: None,
                    msg: None,
                },
                since_ms: Some(1100),
                turn: 0,
                agent: Some("claude".into()),
                is_bare_shell: false,
            }],
            ChildrenRollup::default(),
            vec![],
            false,
            None,
            1,
        );
        // Startup working pulse with turn == 0 within grace preserves TimerExpired
        let o1 = apply_event(
            &s,
            SessionEvent::RuntimeTick(Box::new(RuntimeTickInput {
                live_activity: Some(ActivityState::Working {
                    since_ms: 1100,
                    progress: None,
                    msg: None,
                }),
                has_working_pane: true,
                has_live_term: true,
                ..Default::default()
            })),
            &ctx(1500),
        )
        .unwrap();
        s = o1.next;
        assert!(s.wake().is_some());

        // Settle to Idle starts hysteresis, then past hysteresis completes Idle & clears awaiting_restore_settle
        let o2 = apply_event(
            &s,
            SessionEvent::RuntimeTick(Box::new(RuntimeTickInput {
                live_activity: Some(ActivityState::Idle),
                has_live_term: true,
                ..Default::default()
            })),
            &ctx(2000),
        )
        .unwrap();
        s = o2.next;
        let o3 = apply_event(
            &s,
            SessionEvent::RuntimeTick(Box::new(RuntimeTickInput {
                live_activity: Some(ActivityState::Idle),
                has_live_term: true,
                ..Default::default()
            })),
            &ctx(4100),
        )
        .unwrap();
        s = o3.next;
        assert!(s.wake().is_some());
        assert!(!s.wake().unwrap().awaiting_restore_settle);

        // Next real user work consumes TimerExpired immediately
        let o4 = apply_event(
            &s,
            SessionEvent::RuntimeTick(Box::new(RuntimeTickInput {
                live_activity: Some(ActivityState::Working {
                    since_ms: 5000,
                    progress: None,
                    msg: None,
                }),
                has_working_pane: true,
                has_live_term: true,
                ..Default::default()
            })),
            &ctx(5000),
        )
        .unwrap();
        assert!(o4.next.wake().is_none());
        let _ = rt_work;
    }

    #[test]
    fn sleeping_keeps_the_last_activity() {
        let tick = |act: ActivityState, live: bool| {
            SessionEvent::RuntimeTick(Box::new(RuntimeTickInput {
                live_activity: Some(act),
                has_live_term: live,
                has_dormant_pane: !live,
                has_keep_dormant: !live,
                all_panes_detached: !live,
                ..Default::default()
            }))
        };
        for state in [
            ActivityState::Done,
            ActivityState::PlanReady,
            ActivityState::Failed {
                exit_code: None,
                msg: None,
            },
        ] {
            let mut live = SessionAggregate::new_default("tb-sleep", 0);
            live.last_activity_at = 1_000;
            live.activity.state = state.clone();
            let snapshot = SessionSnapshot {
                agent: "codex".into(),
                ..Default::default()
            };
            let slept = apply_event(
                &live,
                SessionEvent::Unload {
                    snapshot,
                    force: true,
                    live_activity: Some(state.clone()),
                    has_busy_pane: false,
                    has_live_children: false,
                },
                &ctx(50_000),
            )
            .unwrap()
            .next;
            assert!(slept.is_dormant());
            let after = apply_event(&slept, tick(ActivityState::Idle, false), &ctx(50_300))
                .unwrap()
                .next;
            assert_eq!(after.activity.state, ActivityState::Idle);
            assert_eq!(after.last_activity_at, 1_000, "{state:?}");

            let awake = apply_event(&live, tick(ActivityState::Idle, true), &ctx(50_300))
                .unwrap()
                .next;
            assert_eq!(awake.last_activity_at, 50_300, "{state:?} on a live agent");
        }
    }

    #[test]
    fn pending_intent_golden_parity() {
        let raw = include_str!("../../../protocol/session_transitions.golden.json");
        let doc: serde_json::Value = serde_json::from_str(raw).unwrap();
        let now = 50_000;
        for case in doc["pending_intent_cases"].as_array().unwrap() {
            let cid = case["id"].as_str().unwrap();
            let iv = &case["initial_view"];
            let mut s = SessionAggregate::new_default("tb-pi", now);
            let shelf = match iv["shelf"].as_str().unwrap() {
                "pinned" => Shelf::Pinned {
                    pinned_at: now - 100,
                },
                "settled" => Shelf::Settled {
                    settled_at: now - 100,
                    reason: "manual".into(),
                    anchor: None,
                    child_baseline: BTreeMap::new(),
                },
                "snoozed" => Shelf::Snoozed {
                    snoozed_at: now - 100,
                    until_ms: now + 60_000,
                    anchor: None,
                    child_baseline: BTreeMap::new(),
                },
                "archived" => Shelf::Archived {
                    archived_at: now - 100,
                    settled_at: now - 100,
                },
                _ => Shelf::Active { activated_at: now },
            };
            s = s.with_shelf_for_test(shelf);
            let eff_act = ActivityState::from_wire(
                iv["effectiveActivity"].as_str().unwrap_or("idle"),
                None,
                None,
                None,
                Some(now),
                now,
            );
            s = s.with_activity_for_test(eff_act.clone());
            if iv["wake"].is_object() {
                s = s.with_wake_for_test(Some(WakeSignal {
                    seq: iv["wake"]["seq"].as_u64().unwrap_or(1),
                    origin: WakeOrigin::TimerExpired {
                        snoozed_at: 1000,
                        until_ms: 5000,
                    },
                    woke_at_ms: 5000,
                    awaiting_restore_settle: false,
                    restore_grace_until_ms: None,
                }));
            }
            s = s.with_unread_for_test(iv["unread"].as_bool().unwrap_or(false), 0, 0);
            let rt = LiveRuntime::from_panes_and_children(
                vec![PaneObservation {
                    pane_id: "p0".into(),
                    terminal: Some("t0".into()),
                    activity: eff_act.clone(),
                    since_ms: Some(now),
                    turn: 0,
                    agent: None,
                    is_bare_shell: false,
                }],
                ChildrenRollup::default(),
                vec![],
                false,
                None,
                1,
            );

            let intent = &case["intent"];
            let ev = match intent["kind"].as_str().unwrap() {
                "pin" => SessionEvent::Pin {
                    pinned: intent["pinned"].as_bool().unwrap(),
                },
                "settle" => SessionEvent::Settle {
                    settled: intent["settled"].as_bool().unwrap(),
                    reason: intent["reason"].as_str().map(str::to_string),
                    live_activity: None,
                    live_turn: None,
                    children_active: false,
                    child_baseline: BTreeMap::new(),
                },
                "snooze" => SessionEvent::Snooze {
                    until_ms: intent["untilMs"].as_i64().unwrap(),
                    auto_unload_if_idle: false,
                    live_activity: None,
                    live_turn: None,
                    children_active: false,
                    child_baseline: BTreeMap::new(),
                },
                "wake" => SessionEvent::Wake,
                "dismiss_woke" => SessionEvent::DismissWoke,
                "archive" => SessionEvent::Archive {
                    archived: intent["archived"].as_bool().unwrap(),
                    live_activity: None,
                    has_busy_pane: false,
                    has_live_children: false,
                },
                "mark_unread" => SessionEvent::MarkUnread {
                    unread: intent["unread"].as_bool().unwrap(),
                },
                "rename" => SessionEvent::Rename {
                    title: intent["title"].as_str().map(str::to_string),
                    synced_tab_name: None,
                },
                other => panic!("unknown intent {other}"),
            };
            let out = apply_event(&s, ev, &ctx(now + 10)).unwrap();
            let view = out.next.project(&rt, None, now + 10);
            let exp = &case["expected"];
            assert_eq!(view.shelf, exp["shelf"].as_str().unwrap(), "{cid} shelf");
            assert_eq!(
                view.wake.is_some(),
                exp["wakePresent"].as_bool().unwrap(),
                "{cid} wakePresent"
            );
            assert_eq!(
                view.unread,
                exp["unread"].as_bool().unwrap(),
                "{cid} unread"
            );
            assert_eq!(
                view.primary_attention.as_ref().map(|a| a.kind.as_str()),
                exp["primaryAttentionKind"].as_str(),
                "{cid} primaryAttentionKind"
            );
            if let Some(t) = exp["title"].as_str() {
                assert_eq!(view.title, t, "{cid} title");
            }
        }
    }

    #[test]
    fn primary_attention_ranks_woke_above_plan_ready_and_below_failed() {
        let now = 20_000;
        let base =
            SessionAggregate::new_default("t-prio", now).with_wake_for_test(Some(WakeSignal {
                seq: 1,
                origin: WakeOrigin::TimerExpired {
                    snoozed_at: 1_000,
                    until_ms: 5_000,
                },
                woke_at_ms: 5_000,
                awaiting_restore_settle: false,
                restore_grace_until_ms: None,
            }));

        let make_rt = |act: ActivityState| {
            LiveRuntime::from_panes_and_children(
                vec![PaneObservation {
                    pane_id: "p0".into(),
                    terminal: Some("t0".into()),
                    activity: act,
                    since_ms: Some(now),
                    turn: 0,
                    agent: Some("claude".into()),
                    is_bare_shell: false,
                }],
                ChildrenRollup::default(),
                vec![],
                false,
                None,
                1,
            )
        };

        // woke (rank 3) beats plan_ready (rank 2)
        let plan_view = base.project(&make_rt(ActivityState::PlanReady), None, now);
        assert_eq!(
            plan_view
                .primary_attention
                .as_ref()
                .map(|a| (a.kind.as_str(), a.urgency_rank)),
            Some(("woke", 3))
        );
        assert!(plan_view.wake.is_some());

        // failed (rank 4) masks woke (rank 3)
        let failed_view = base.project(
            &make_rt(ActivityState::Failed {
                exit_code: Some(1),
                msg: Some("boom".into()),
            }),
            None,
            now,
        );
        assert_eq!(
            failed_view
                .primary_attention
                .as_ref()
                .map(|a| (a.kind.as_str(), a.urgency_rank)),
            Some(("failed", 4))
        );
        assert!(failed_view.wake.is_some());

        // awaiting_input (rank 5) and pending_approval (rank 6) mask woke
        let wait_view = base.project(
            &make_rt(ActivityState::Blocked {
                kind: BlockedKind::Question,
                progress: None,
                msg: None,
            }),
            None,
            now,
        );
        assert_eq!(
            wait_view
                .primary_attention
                .as_ref()
                .map(|a| (a.kind.as_str(), a.urgency_rank)),
            Some(("awaiting_input", 5))
        );
        let perm_view = base.project(
            &make_rt(ActivityState::Blocked {
                kind: BlockedKind::Permission,
                progress: None,
                msg: None,
            }),
            None,
            now,
        );
        assert_eq!(
            perm_view
                .primary_attention
                .as_ref()
                .map(|a| (a.kind.as_str(), a.urgency_rank)),
            Some(("pending_approval", 6))
        );
    }

    #[test]
    fn hysteresis_promotes_completed_and_plan_ready_to_working_consistently() {
        let mut s = SessionAggregate::new_default("t-hyst", 1_000);
        s.activity.state = ActivityState::Working {
            since_ms: 1_000,
            progress: None,
            msg: None,
        };
        s.activity.working_since = Some(1_000);
        s.activity.working_left_at = Some(2_000);

        for pane_act in [ActivityState::Done, ActivityState::PlanReady] {
            let rt = LiveRuntime::from_panes_and_children(
                vec![PaneObservation {
                    pane_id: "p0".into(),
                    terminal: Some("t0".into()),
                    activity: pane_act,
                    since_ms: Some(2_000),
                    turn: 1,
                    agent: Some("claude".into()),
                    is_bare_shell: false,
                }],
                ChildrenRollup::default(),
                vec![],
                false,
                None,
                0,
            );
            let view = s.project(&rt, None, 2_500);
            assert!(view.is_working_effective);
            assert_eq!(view.own_activity, "working");
            assert_eq!(view.effective_activity, "working");
            assert!(view.primary_attention.is_none());
        }
    }

    #[test]
    fn compound_resume_wake_false_preserves_timer_expired_wake() {
        let mut s = SessionAggregate::new_default("t-res-wake", 1_000);
        s.shelf = Shelf::Active {
            activated_at: 1_000,
        };
        s.dormancy = Dormancy::Dormant { unloaded_at: 1_500 };
        s.attention.wake = Some(WakeSignal {
            seq: 4,
            origin: WakeOrigin::TimerExpired {
                snoozed_at: 1_000,
                until_ms: 2_000,
            },
            woke_at_ms: 2_000,
            awaiting_restore_settle: true,
            restore_grace_until_ms: Some(10_000),
        });
        let out = apply_event(
            &s,
            SessionEvent::CompoundResume {
                unsettle: false,
                unarchive: false,
                wake: false,
                pin: false,
                preserve_woke: false,
                snooze_expired: false,
                space_id: Some("sp-1".into()),
                fallback_snapshot: None,
                sync_resolved_snapshot: false,
                home_cwd: "/tmp".into(),
                extra_panes: vec![],
            },
            &ctx(3_000),
        )
        .expect("compound resume");
        assert!(
            matches!(
                out.next.attention.wake.as_ref().map(|w| &w.origin),
                Some(WakeOrigin::TimerExpired { .. })
            ),
            "wake: false on Active session must preserve TimerExpired wake"
        );
    }

    fn parent_working() -> SessionAggregate {
        let mut parent =
            SessionAggregate::new_default("parent", 1_000).with_unread_for_test(false, 1, 2);
        parent.activity.state = ActivityState::Working {
            since_ms: 1_000,
            progress: None,
            msg: None,
        };
        parent.activity.working_since = Some(1_000);
        parent
    }

    fn child_working_tick() -> RuntimeTickInput {
        RuntimeTickInput {
            live_activity: Some(ActivityState::Done),
            max_turn: 2,
            has_live_term: true,
            terminals_ready: true,
            has_active_children: true,
            has_working_children: true,
            ..Default::default()
        }
    }

    fn child_await_ctx(now_ms: i64, auto_await_children: bool) -> TransitionCtx {
        TransitionCtx {
            working_hysteresis_ms: 0,
            auto_await_children,
            ..ctx(now_ms)
        }
    }

    #[test]
    fn auto_await_children_on_finishing_work_marks_turn_seen_and_still_refreshes_git() {
        let parent = parent_working().with_wake_for_test(Some(WakeSignal {
            seq: 1,
            origin: WakeOrigin::TimerExpired {
                snoozed_at: 500,
                until_ms: 900,
            },
            woke_at_ms: 900,
            awaiting_restore_settle: false,
            restore_grace_until_ms: None,
        }));
        let start_ctx = TransitionCtx {
            auto_await_children: true,
            ..ctx(2_000)
        };
        let grace = apply_event(
            &parent,
            SessionEvent::RuntimeTick(Box::new(child_working_tick())),
            &start_ctx,
        )
        .unwrap();
        assert!(grace.next.awaiting_children_since().is_none());

        let out = apply_event(
            &grace.next,
            SessionEvent::RuntimeTick(Box::new(child_working_tick())),
            &TransitionCtx {
                now_ms: 4_000,
                ..start_ctx
            },
        )
        .unwrap();

        assert_eq!(out.next.awaiting_children_since(), Some(4_000));
        assert_eq!(out.next.activity.state, ActivityState::Done);
        assert!(out.effects.contains(&SessionEffect::FinishedWorking));
        assert!(!out.next.is_unread());
        assert_eq!(out.next.seen_turn(), out.next.last_turn());
        assert!(out.next.wake().is_none());
    }

    #[test]
    fn auto_await_children_on_recorded_turn_respects_manual_opt_out_until_next_turn() {
        let parent =
            SessionAggregate::new_default("parent", 1_000).with_unread_for_test(true, 1, 1);
        let tick = child_working_tick();
        let out = apply_event(
            &parent,
            SessionEvent::RuntimeTick(Box::new(tick.clone())),
            &child_await_ctx(2_000, true),
        )
        .unwrap();
        assert_eq!(out.next.awaiting_children_since(), Some(2_000));
        assert_eq!(out.next.seen_turn(), 2);
        assert!(!out.next.is_unread());

        let disabled = apply_event(
            &out.next,
            SessionEvent::AwaitChildren {
                awaiting: false,
                live_activity: None,
                has_working_children: true,
                has_attention_or_failed_children: false,
            },
            &child_await_ctx(3_000, true),
        )
        .unwrap();
        let same_turn = apply_event(
            &disabled.next,
            SessionEvent::RuntimeTick(Box::new(tick.clone())),
            &child_await_ctx(4_000, true),
        )
        .unwrap();
        assert!(same_turn.next.awaiting_children_since().is_none());

        let next_turn = apply_event(
            &same_turn.next,
            SessionEvent::RuntimeTick(Box::new(RuntimeTickInput {
                max_turn: 3,
                ..tick
            })),
            &child_await_ctx(5_000, true),
        )
        .unwrap();
        assert_eq!(next_turn.next.awaiting_children_since(), Some(5_000));

        let continuous_wait = apply_event(
            &next_turn.next,
            SessionEvent::RuntimeTick(Box::new(RuntimeTickInput {
                max_turn: 4,
                ..child_working_tick()
            })),
            &child_await_ctx(6_000, true),
        )
        .unwrap();
        assert_eq!(continuous_wait.next.awaiting_children_since(), Some(5_000));
        assert_eq!(continuous_wait.next.seen_turn(), 4);
    }

    #[test]
    fn manual_child_await_mode_keeps_turn_completion() {
        let out = apply_event(
            &parent_working(),
            SessionEvent::RuntimeTick(Box::new(child_working_tick())),
            &child_await_ctx(2_000, false),
        )
        .unwrap();
        assert!(out.next.awaiting_children_since().is_none());
        assert!(out.effects.contains(&SessionEffect::FinishedWorking));
        assert!(out.next.is_unread());
    }

    #[test]
    fn auto_await_children_does_not_mask_own_or_child_attention() {
        for (live_activity, child_attention, child_failed) in [
            (ActivityState::Done, true, false),
            (ActivityState::Done, false, true),
            (
                ActivityState::Blocked {
                    kind: BlockedKind::Question,
                    progress: None,
                    msg: None,
                },
                false,
                false,
            ),
            (ActivityState::PlanReady, false, false),
        ] {
            let out = apply_event(
                &parent_working(),
                SessionEvent::RuntimeTick(Box::new(RuntimeTickInput {
                    live_activity: Some(live_activity),
                    max_turn: 3,
                    has_attention_children: child_attention,
                    child_failed,
                    ..child_working_tick()
                })),
                &child_await_ctx(2_000, true),
            )
            .unwrap();
            assert!(out.next.awaiting_children_since().is_none());
        }
    }

    #[test]
    fn auto_await_children_releases_when_children_finish_and_marks_inactive_tab_unread() {
        let out = apply_event(
            &parent_working(),
            SessionEvent::RuntimeTick(Box::new(child_working_tick())),
            &child_await_ctx(2_000, true),
        )
        .unwrap();
        assert_eq!(out.next.awaiting_children_since(), Some(2_000));
        for tab_active in [false, true] {
            let done = apply_event(
                &out.next,
                SessionEvent::RuntimeTick(Box::new(RuntimeTickInput {
                    tab_active,
                    has_active_children: false,
                    has_working_children: false,
                    ..child_working_tick()
                })),
                &child_await_ctx(3_000, true),
            )
            .unwrap();
            assert!(done.next.awaiting_children_since().is_none());
            assert_eq!(done.next.is_unread(), !tab_active);
            assert!(
                done.effects.contains(&SessionEffect::FinishedWorking),
                "children finishing refreshes the parent's git state"
            );
        }
    }

    #[test]
    fn await_children_lifecycle_guards_all_rule_escalation_and_shelf_clears() {
        let rt_done_with_working_child = LiveRuntime::from_panes_and_children(
            vec![PaneObservation {
                pane_id: "p0".into(),
                terminal: Some("t0".into()),
                activity: ActivityState::Done,
                since_ms: Some(1_000),
                turn: 1,
                agent: Some("claude".into()),
                is_bare_shell: false,
            }],
            ChildrenRollup {
                total: 2,
                working: 2,
                highest_status: "working".into(),
                has_active: true,
                ..Default::default()
            },
            vec![],
            false,
            None,
            0,
        );

        let mut base = SessionAggregate::new_default("t-await", 1_000);
        base.activity.state = ActivityState::Done;
        base.attention.unread = true;
        base.attention.last_turn = 2;
        base.attention.seen_turn = 1;
        base.attention.wake = Some(WakeSignal {
            seq: 1,
            origin: WakeOrigin::TimerExpired {
                snoozed_at: 500,
                until_ms: 900,
            },
            woke_at_ms: 900,
            awaiting_restore_settle: false,
            restore_grace_until_ms: None,
        });

        // Ineligible cases must be no-op (`changed == false`)
        for ev in [
            SessionEvent::AwaitChildren {
                awaiting: true,
                live_activity: Some(ActivityState::Done),
                has_working_children: false,
                has_attention_or_failed_children: false,
            },
            SessionEvent::AwaitChildren {
                awaiting: true,
                live_activity: Some(ActivityState::Done),
                has_working_children: true,
                has_attention_or_failed_children: true,
            },
            SessionEvent::AwaitChildren {
                awaiting: true,
                live_activity: Some(ActivityState::Working {
                    since_ms: 1_000,
                    progress: None,
                    msg: None,
                }),
                has_working_children: true,
                has_attention_or_failed_children: false,
            },
            SessionEvent::AwaitChildren {
                awaiting: true,
                live_activity: Some(ActivityState::Blocked {
                    kind: BlockedKind::Question,
                    progress: None,
                    msg: None,
                }),
                has_working_children: true,
                has_attention_or_failed_children: false,
            },
        ] {
            let no = apply_event(&base, ev, &ctx(2_000)).unwrap();
            assert!(!no.changed);
            assert!(no.next.awaiting_children_since().is_none());
        }

        // Settled session is ineligible
        let mut settled = base.clone();
        settled.shelf = Shelf::Settled {
            settled_at: 1_500,
            reason: "manual".into(),
            anchor: None,
            child_baseline: BTreeMap::new(),
        };
        let no_settled = apply_event(
            &settled,
            SessionEvent::AwaitChildren {
                awaiting: true,
                live_activity: Some(ActivityState::Done),
                has_working_children: true,
                has_attention_or_failed_children: false,
            },
            &ctx(2_000),
        )
        .unwrap();
        assert!(!no_settled.changed);

        // Valid transition -> Working shelf via awaiting_children_since while own_activity stays completed
        let awaiting_out = apply_event(
            &base,
            SessionEvent::AwaitChildren {
                awaiting: true,
                live_activity: Some(ActivityState::Done),
                has_working_children: true,
                has_attention_or_failed_children: false,
            },
            &ctx(2_000),
        )
        .unwrap();
        assert!(awaiting_out.changed);
        assert_eq!(awaiting_out.next.awaiting_children_since(), Some(2_000));
        assert!(!awaiting_out.next.is_unread());
        assert_eq!(awaiting_out.next.seen_turn(), 2);
        assert!(awaiting_out.next.wake().is_none());

        let view = awaiting_out
            .next
            .project(&rt_done_with_working_child, None, 2_500);
        assert!(view.is_working_effective);
        assert_eq!(view.own_activity, "completed");
        assert_eq!(view.effective_activity, "working");
        assert_eq!(view.awaiting_children_since, Some(2_000));
        assert!(view.primary_attention.is_none());

        // When terminals are not yet loaded (`terminals_ready == false`), !has_working_children must NOT auto-release
        let not_ready = apply_event(
            &awaiting_out.next,
            SessionEvent::RuntimeTick(Box::new(RuntimeTickInput {
                space_id: "sp1".into(),
                tab_active: false,
                live_activity: Some(ActivityState::Done),
                has_live_term: true,
                terminals_ready: false,
                has_active_children: false,
                has_working_children: false,
                ..Default::default()
            })),
            &ctx(2_500),
        )
        .unwrap();
        assert_eq!(not_ready.next.awaiting_children_since(), Some(2_000));
        assert!(!not_ready.next.is_unread());

        // Multi-child `all` rule: still 1 child working -> stays awaiting_children
        let still_working = apply_event(
            &awaiting_out.next,
            SessionEvent::RuntimeTick(Box::new(RuntimeTickInput {
                space_id: "sp1".into(),
                tab_active: false,
                live_activity: Some(ActivityState::Done),
                has_live_term: true,
                terminals_ready: true,
                has_active_children: true,
                has_working_children: true,
                ..Default::default()
            })),
            &ctx(3_000),
        )
        .unwrap();
        assert_eq!(still_working.next.awaiting_children_since(), Some(2_000));

        // All children finish (`!has_working_children`) while tab inactive -> clears + updates last_activity_at + sets unread
        let all_done_inactive = apply_event(
            &still_working.next,
            SessionEvent::RuntimeTick(Box::new(RuntimeTickInput {
                space_id: "sp1".into(),
                tab_active: false,
                live_activity: Some(ActivityState::Done),
                has_live_term: true,
                terminals_ready: true,
                has_active_children: false,
                has_working_children: false,
                ..Default::default()
            })),
            &ctx(4_000),
        )
        .unwrap();
        assert!(all_done_inactive.next.awaiting_children_since().is_none());
        assert_eq!(all_done_inactive.next.last_activity_at, 4_000);
        assert!(all_done_inactive.next.is_unread());

        // All children finish while tab active -> clears without setting unread
        let all_done_active = apply_event(
            &still_working.next,
            SessionEvent::RuntimeTick(Box::new(RuntimeTickInput {
                space_id: "sp1".into(),
                tab_active: true,
                live_activity: Some(ActivityState::Done),
                has_live_term: true,
                terminals_ready: true,
                has_active_children: false,
                has_working_children: false,
                ..Default::default()
            })),
            &ctx(4_000),
        )
        .unwrap();
        assert!(all_done_active.next.awaiting_children_since().is_none());
        assert!(!all_done_active.next.is_unread());

        // Child attention escalates and clears immediately
        let escalated = apply_event(
            &still_working.next,
            SessionEvent::RuntimeTick(Box::new(RuntimeTickInput {
                space_id: "sp1".into(),
                tab_active: false,
                live_activity: Some(ActivityState::Done),
                has_live_term: true,
                has_active_children: true,
                has_working_children: true,
                has_attention_children: true,
                ..Default::default()
            })),
            &ctx(3_500),
        )
        .unwrap();
        assert!(escalated.next.awaiting_children_since().is_none());

        // Parent own turn starts clears immediately
        let parent_turn = apply_event(
            &still_working.next,
            SessionEvent::RuntimeTick(Box::new(RuntimeTickInput {
                space_id: "sp1".into(),
                tab_active: true,
                live_activity: Some(ActivityState::Working {
                    since_ms: 3_600,
                    progress: None,
                    msg: None,
                }),
                has_working_pane: true,
                turn_started: true,
                has_live_term: true,
                has_active_children: true,
                has_working_children: true,
                ..Default::default()
            })),
            &ctx(3_600),
        )
        .unwrap();
        assert!(parent_turn.next.awaiting_children_since().is_none());

        // Manual return (`awaiting: false`) clears without setting unread
        let manual_return = apply_event(
            &still_working.next,
            SessionEvent::AwaitChildren {
                awaiting: false,
                live_activity: None,
                has_working_children: true,
                has_attention_or_failed_children: false,
            },
            &ctx(3_700),
        )
        .unwrap();
        assert!(manual_return.next.awaiting_children_since().is_none());
        assert!(!manual_return.next.is_unread());

        // Shelf transitions clear awaiting_children_since
        let pinned = apply_event(
            &still_working.next,
            SessionEvent::Pin { pinned: true },
            &ctx(3_800),
        )
        .unwrap();
        assert!(pinned.next.awaiting_children_since().is_none());
        let settled_out = apply_event(
            &still_working.next,
            SessionEvent::Settle {
                settled: true,
                reason: Some("manual".into()),
                live_activity: Some(ActivityState::Done),
                live_turn: None,
                children_active: true,
                child_baseline: BTreeMap::new(),
            },
            &ctx(3_800),
        )
        .unwrap();
        assert!(settled_out.next.awaiting_children_since().is_none());
    }

    #[test]
    fn sanitize_preview_lines_strips_kitty_placeholders_and_caps_line_length() {
        let kitty_line = format!("{}hello world", "\u{10EEEE}\u{0305}\u{030D}".repeat(120));
        let long_line = "x".repeat(500);
        let raw = format!("{kitty_line}\n{long_line}\n");
        let lines = sanitize_preview_lines(&raw, 14);
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0], "hello world");
        assert_eq!(lines[1].chars().count(), MAX_PREVIEW_LINE_CHARS);
        assert!(lines[1].ends_with('…'));
    }

    #[test]
    fn sanitize_preview_lines_keeps_one_blank_line_between_steps() {
        let raw = "\n  \n● Read\n  148 lines\n\n\x1b[0m   \n\n● Bash\n  23 pass\n\nDone.\n\n\n";
        let all = [
            "● Read",
            "  148 lines",
            "",
            "● Bash",
            "  23 pass",
            "",
            "Done.",
        ];
        let lines = sanitize_preview_lines(raw, 14);
        assert_eq!(lines, all);
        // Clients send stored lines back, so a second pass must change nothing.
        assert_eq!(sanitize_preview_lines(&lines.join("\n"), 14), all);
        assert_eq!(
            sanitize_preview_lines(raw, 5),
            all[3..],
            "no blank line at the cut"
        );
        assert_eq!(preview_tail(&lines, 2), &all[6..]);
        assert!(sanitize_preview_lines("\n \n\n", 14).is_empty());
    }

    #[test]
    fn bound_tracked_prs_preserves_open_and_settle_causers_while_capping_terminal_history() {
        let mut prs = Vec::new();
        for i in 1..=20 {
            prs.push(TrackedPr {
                repo: "github.com/org/repo".into(),
                branch: format!("merged-{i}"),
                number: Some(i),
                state: Some("MERGED".into()),
                last_pushed_at: i * 1000,
                ..Default::default()
            });
        }
        prs.push(TrackedPr {
            repo: "github.com/org/repo".into(),
            branch: "open-1".into(),
            number: Some(99),
            state: Some("OPEN".into()),
            last_pushed_at: 500,
            ..Default::default()
        });
        prs.push(TrackedPr {
            repo: "github.com/org/repo".into(),
            branch: "settle-causer".into(),
            number: Some(1),
            state: Some("MERGED".into()),
            last_pushed_at: 100,
            caused_settle_at: Some(9999),
            ..Default::default()
        });
        let bounded = bound_tracked_prs(prs);
        assert_eq!(bounded.len(), MAX_TERMINAL_TRACKED_PRS + 2);
        assert!(bounded.iter().any(|p| p.branch == "open-1"));
        assert!(bounded.iter().any(|p| p.branch == "settle-causer"));
        assert!(bounded.iter().any(|p| p.branch == "merged-20"));
        assert!(!bounded.iter().any(|p| p.branch == "merged-1"));
    }

    fn test_auto_policy(auto_settle_days: Option<i64>) -> SessionAutomationPolicy {
        SessionAutomationPolicy {
            working_hysteresis_ms: 0,
            auto_settle_on_merge: false,
            auto_settle_days,
            keep_open_prs: false,
            unload_settled: false,
            unload_snoozed: false,
            unload_grace_ms: 60_000,
            auto_resume_on_unsettle: true,
        }
    }

    #[test]
    fn inactive_auto_settle_resets_window_on_shelf_reactivation_without_bumping_last_activity() {
        const DAY: i64 = 86_400_000;
        let old_act = 1_000_000;
        let now = old_act + 2 * DAY;
        let cfg = test_auto_policy(Some(1));
        let rt = LiveRuntime {
            has_term_pane: true,
            ..Default::default()
        };
        let ctx = TransitionCtx {
            now_ms: now,
            working_hysteresis_ms: 0,
            snooze_wake_policy: SnoozeWakePolicy::OnEscalation,
            auto_await_children: false,
        };

        // 1. Settled with old last_activity_at -> manual unsettle grants a fresh 1-day window.
        let settled = SessionAggregate::new_default("t-unsettle", old_act).with_shelf_for_test(
            Shelf::Settled {
                settled_at: old_act + DAY,
                reason: "inactive".into(),
                anchor: None,
                child_baseline: BTreeMap::new(),
            },
        );
        let out = apply_event(
            &settled,
            SessionEvent::Settle {
                settled: false,
                reason: None,
                live_activity: None,
                live_turn: None,
                children_active: false,
                child_baseline: BTreeMap::new(),
            },
            &ctx,
        )
        .unwrap();
        assert_eq!(out.next.shelf, Shelf::Active { activated_at: now });
        assert_eq!(out.next.last_activity_at, old_act);
        let dl_now = out
            .next
            .next_deadlines(&rt, false, false, &cfg, None, now + 10_000);
        assert!(!dl_now.days_settle_due);
        assert_eq!(dl_now.auto_settle_days_at, Some(now + DAY));
        let dl_later = out
            .next
            .next_deadlines(&rt, false, false, &cfg, None, now + DAY);
        assert!(dl_later.days_settle_due);

        // 2. Non-resume SnoozeExpired with old last_activity_at -> Active + WakeSignal preserved.
        let snoozed =
            SessionAggregate::new_default("t-snz", old_act).with_shelf_for_test(Shelf::Snoozed {
                snoozed_at: now - 3 * 3_600_000,
                until_ms: now - 1_000,
                anchor: None,
                child_baseline: BTreeMap::new(),
            });
        let woke = apply_event(
            &snoozed,
            SessionEvent::SnoozeExpired {
                will_auto_resume: false,
            },
            &ctx,
        )
        .unwrap();
        assert_eq!(woke.next.shelf, Shelf::Active { activated_at: now });
        assert_eq!(woke.next.last_activity_at, old_act);
        assert!(woke.next.attention.wake.is_some());
        let dl_woke = woke
            .next
            .next_deadlines(&rt, false, false, &cfg, None, now + 10_000);
        assert!(!dl_woke.days_settle_due);
        assert_eq!(dl_woke.auto_settle_days_at, Some(now + DAY));

        // 3. Manual Wake, Unpin after 5 days, Unarchive after 30 days all grant a fresh window.
        let manual_wake = apply_event(&snoozed, SessionEvent::Wake, &ctx).unwrap();
        assert_eq!(manual_wake.next.shelf, Shelf::Active { activated_at: now });
        assert_eq!(manual_wake.next.last_activity_at, old_act);

        let pinned = SessionAggregate::new_default("t-pin", old_act)
            .with_shelf_for_test(Shelf::Pinned { pinned_at: old_act });
        let ctx_5d = TransitionCtx {
            now_ms: now + 5 * DAY,
            working_hysteresis_ms: 0,
            snooze_wake_policy: SnoozeWakePolicy::OnEscalation,
            auto_await_children: false,
        };
        let unpinned = apply_event(&pinned, SessionEvent::Pin { pinned: false }, &ctx_5d).unwrap();
        assert_eq!(
            unpinned.next.shelf,
            Shelf::Active {
                activated_at: now + 5 * DAY
            }
        );
        assert_eq!(unpinned.next.last_activity_at, old_act);

        let archived =
            SessionAggregate::new_default("t-arch", old_act).with_shelf_for_test(Shelf::Archived {
                archived_at: old_act,
                settled_at: old_act,
            });
        let ctx_30d = TransitionCtx {
            now_ms: now + 30 * DAY,
            working_hysteresis_ms: 0,
            snooze_wake_policy: SnoozeWakePolicy::OnEscalation,
            auto_await_children: false,
        };
        let unarchived = apply_event(
            &archived,
            SessionEvent::Archive {
                archived: false,
                live_activity: None,
                has_busy_pane: false,
                has_live_children: false,
            },
            &ctx_30d,
        )
        .unwrap();
        assert_eq!(
            unarchived.next.shelf,
            Shelf::Active {
                activated_at: now + 30 * DAY
            }
        );
        assert_eq!(unarchived.next.last_activity_at, old_act);

        // 4. RuntimeTick auto-unsettle on child_failed resets activated_at.
        let tick_out = apply_event(
            &settled,
            SessionEvent::RuntimeTick(Box::new(RuntimeTickInput {
                live_activity: Some(ActivityState::Idle),
                terminals_ready: true,
                child_failed: true,
                ..Default::default()
            })),
            &ctx,
        )
        .unwrap();
        assert_eq!(tick_out.next.shelf, Shelf::Active { activated_at: now });
        assert!(
            !tick_out
                .next
                .next_deadlines(&rt, false, false, &cfg, None, now + 10_000)
                .days_settle_due
        );
    }

    #[test]
    fn active_to_active_wake_dismiss_and_noop_unsettle_preserve_activated_at() {
        const DAY: i64 = 86_400_000;
        let t0 = 1_000_000;
        let t1 = t0 + 12 * 3_600_000;
        let ctx_t1 = TransitionCtx {
            now_ms: t1,
            working_hysteresis_ms: 0,
            snooze_wake_policy: SnoozeWakePolicy::OnEscalation,
            auto_await_children: false,
        };
        let ctx_t2 = TransitionCtx {
            now_ms: t1 + 5_000,
            working_hysteresis_ms: 0,
            snooze_wake_policy: SnoozeWakePolicy::OnEscalation,
            auto_await_children: false,
        };

        let active_woke =
            SessionAggregate::new_default("t-woke", t0).with_wake_for_test(Some(WakeSignal {
                seq: 1,
                origin: WakeOrigin::TimerExpired {
                    snoozed_at: t0 - 10_000,
                    until_ms: t0,
                },
                woke_at_ms: t0,
                awaiting_restore_settle: false,
                restore_grace_until_ms: None,
            }));
        assert_eq!(active_woke.shelf, Shelf::Active { activated_at: t0 });

        // Settle(false) on already-Active session clears wake without renewing activated_at.
        let cleared = apply_event(
            &active_woke,
            SessionEvent::Settle {
                settled: false,
                reason: None,
                live_activity: None,
                live_turn: None,
                children_active: false,
                child_baseline: BTreeMap::new(),
            },
            &ctx_t1,
        )
        .unwrap();
        assert!(cleared.changed);
        assert!(cleared.next.attention.wake.is_none());
        assert_eq!(cleared.next.shelf, Shelf::Active { activated_at: t0 });

        // Repeated no-op Settle(false) and Wake produce no change and keep activated_at.
        let noop_unsettle = apply_event(
            &cleared.next,
            SessionEvent::Settle {
                settled: false,
                reason: None,
                live_activity: None,
                live_turn: None,
                children_active: false,
                child_baseline: BTreeMap::new(),
            },
            &ctx_t2,
        )
        .unwrap();
        assert!(!noop_unsettle.changed);
        assert_eq!(noop_unsettle.next.shelf, Shelf::Active { activated_at: t0 });

        let noop_wake = apply_event(&cleared.next, SessionEvent::Wake, &ctx_t2).unwrap();
        assert!(!noop_wake.changed);
        assert_eq!(noop_wake.next.shelf, Shelf::Active { activated_at: t0 });

        // Reducing threshold from 7d to 1d on a 3d-idle Active session settles immediately.
        let rt = LiveRuntime {
            has_term_pane: true,
            ..Default::default()
        };
        let dl_7d = cleared.next.next_deadlines(
            &rt,
            false,
            false,
            &test_auto_policy(Some(7)),
            None,
            t0 + 3 * DAY,
        );
        assert!(!dl_7d.days_settle_due);
        let dl_1d = cleared.next.next_deadlines(
            &rt,
            false,
            false,
            &test_auto_policy(Some(1)),
            None,
            t0 + 3 * DAY,
        );
        assert!(dl_1d.days_settle_due);
    }

    #[test]
    fn legacy_null_activated_at_falls_back_to_last_activity_at_not_updated_at() {
        let mut row = SessionAggregate::new_default("t-legacy", 1_000).to_persisted_row();
        row.activated_at = None;
        row.last_activity_at = 1_000;
        row.updated_at = 9_999_999;

        // Also verify historical event_log JSON without activatedAt deserializes cleanly.
        let json = serde_json::to_string(&row).unwrap();
        assert!(!json.contains("activatedAt"));
        let decoded: StoredSessionRow = serde_json::from_str(&json).unwrap();
        assert_eq!(decoded.activated_at, None);

        let agg = SessionAggregate::from_persisted_row(decoded);
        assert_eq!(
            agg.shelf,
            Shelf::Active {
                activated_at: 1_000
            }
        );
        assert_eq!(agg.to_persisted_row().activated_at, Some(1_000));
    }
}
