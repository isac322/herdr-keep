use crate::domain::DomainError;
use crate::protocol::domain::{SecondaryPaneSnapshot, ThreadRecord, ThreadSnapshot};

pub const DORMANT_PREVIEW_LINE_CAP: usize = 14;
const RESUME_RESTORE_WOKE_GRACE_MS: i64 = 15_000;

/// Strips ANSI CSI/OSC/ESC sequences, applies carriage-return line overwrites and CSI K line
/// erasures, expands tabs cleanly, and removes C0/C1 control characters so snapshots render as
/// clean plain text.
pub fn strip_ansi_and_controls(raw: &str) -> String {
    let mut line: Vec<char> = Vec::new();
    let mut col: usize = 0;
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
                    // CSI: parameter bytes 0x30..=0x3f, intermediate 0x20..=0x2f, final 0x40..=0x7e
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
                    // OSC / DCS / APC / PM / SOS terminated by BEL (\x07) or ST (\x1b\\)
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
                    // 2-byte ESC sequence (plus optional intermediate bytes 0x20..=0x2f)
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
            // 8-bit C1 CSI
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

pub fn sanitize_preview_lines(raw_screen: &str, max_lines: usize) -> Vec<String> {
    let cleaned: Vec<String> = raw_screen
        .lines()
        .map(strip_ansi_and_controls)
        .filter(|l| !l.trim().is_empty())
        .collect();
    if cleaned.len() > max_lines {
        cleaned[cleaned.len() - max_lines..].to_vec()
    } else {
        cleaned
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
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

    pub fn to_legacy_status(self) -> &'static str {
        match self {
            Self::Question => "awaiting_input",
            Self::Permission | Self::Auth | Self::Unknown => "pending_approval",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SettledActiveAnchor {
    Working,
    Blocked(BlockedKind),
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
            Self::Failed => "failed",
            Self::ChildWorking => "child_working",
        }
    }

    pub fn from_wire(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "working" => Some(Self::Working),
            "blocked:permission" | "permission" | "pending_approval" => {
                Some(Self::Blocked(BlockedKind::Permission))
            }
            "blocked:question" | "question" | "awaiting_input" => {
                Some(Self::Blocked(BlockedKind::Question))
            }
            "blocked:auth" | "auth" => Some(Self::Blocked(BlockedKind::Auth)),
            "blocked:unknown" => Some(Self::Blocked(BlockedKind::Unknown)),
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
    pub fn active_anchor(&self) -> Option<SettledActiveAnchor> {
        match self {
            Self::Working { .. } => Some(SettledActiveAnchor::Working),
            Self::Blocked { kind, .. } => Some(SettledActiveAnchor::Blocked(*kind)),
            _ => None,
        }
    }

    pub fn snooze_anchor(&self) -> Option<SettledActiveAnchor> {
        match self {
            Self::Working { .. } => Some(SettledActiveAnchor::Working),
            Self::Blocked { kind, .. } => Some(SettledActiveAnchor::Blocked(*kind)),
            Self::Failed { .. } => Some(SettledActiveAnchor::Failed),
            _ => None,
        }
    }

    pub fn is_busy_for_archive(&self) -> bool {
        matches!(self, Self::Working { .. } | Self::Blocked { .. })
    }

    pub fn is_working(&self) -> bool {
        matches!(self, Self::Working { .. })
    }

    pub fn as_legacy_status(&self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Working { .. } => "working",
            Self::Blocked { kind, .. } => kind.to_legacy_status(),
            Self::Done => "completed",
            Self::PlanReady => "plan_ready",
            Self::Failed { .. } => "failed",
        }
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

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ShelfState {
    Active {
        woke_from_snooze: bool,
    },
    Pinned {
        pinned_at: i64,
    },
    Settled {
        settled_at: i64,
        reason: String,
        while_active: Option<SettledActiveAnchor>,
    },
    Snoozed {
        snoozed_at: i64,
        until_ms: i64,
        while_active: Option<SettledActiveAnchor>,
    },
    Archived {
        archived_at: i64,
        settled_at: i64,
    },
}

impl ShelfState {
    pub fn as_wire(&self) -> &'static str {
        match self {
            Self::Active { .. } => "active",
            Self::Pinned { .. } => "pinned",
            Self::Settled { .. } => "settled",
            Self::Snoozed { .. } => "snoozed",
            Self::Archived { .. } => "archived",
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum DormantState {
    Live,
    Dormant { unloaded_at: i64 },
}

impl DormantState {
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

#[derive(Clone, Debug, PartialEq)]
pub struct ThreadState {
    pub id: String,
    pub space_id: String,
    pub title: String,
    pub title_source: String,
    pub last_seen_tab_name: String,
    pub jsonl_title: String,
    pub jsonl_title_checked_at: i64,
    pub session_discovery_checked_at: i64,
    pub created_at: i64,
    pub updated_at: i64,
    pub last_activity_at: i64,
    pub shelf: ShelfState,
    pub activity: ActivityState,
    pub working_left_at: Option<i64>,
    pub dormant: DormantState,
    pub seen_turn: i64,
    pub last_turn: i64,
    /// Count of agent turn starts detected per terminal. Clients compare it while a woken tab is
    /// focused to dismiss the woke alert once the user starts a new turn there.
    pub turn_starts: i64,
    pub unread: bool,
    pub snapshot: Option<ThreadSnapshot>,
    pub last_known_agent: Option<String>,
    pub live_agent: Option<String>,
    pub live_session_id: Option<String>,
    pub live_session_file: Option<String>,
    pub agent_started_at_ms: Option<i64>,
    pub revision: i64,
}

impl ThreadState {
    pub fn new_default(tab_id: &str, now_ms: i64) -> Self {
        Self {
            id: tab_id.to_string(),
            space_id: String::new(),
            title: "Thread".to_string(),
            title_source: "auto".to_string(),
            last_seen_tab_name: String::new(),
            jsonl_title: String::new(),
            jsonl_title_checked_at: 0,
            session_discovery_checked_at: 0,
            created_at: now_ms,
            updated_at: now_ms,
            last_activity_at: now_ms,
            shelf: ShelfState::Active {
                woke_from_snooze: false,
            },
            activity: ActivityState::Idle,
            working_left_at: None,
            dormant: DormantState::Live,
            seen_turn: 0,
            last_turn: 0,
            turn_starts: 0,
            unread: false,
            snapshot: None,
            last_known_agent: None,
            live_agent: None,
            live_session_id: None,
            live_session_file: None,
            agent_started_at_ms: None,
            revision: 0,
        }
    }

    /// Deterministically converts a v1 `ThreadRecord` DTO into canonical normalized `ThreadState`.
    /// Normalizes legacy dirty rows using strict shelf precedence: archived > snoozed > settled > pinned > active.
    pub fn from_record(rec: &ThreadRecord) -> Self {
        let activity = ActivityState::from_wire(
            &rec.last_status,
            rec.status_kind.as_deref(),
            rec.status_msg.as_deref(),
            rec.status_progress,
            rec.working_since,
            rec.updated_at.max(rec.created_at),
        );

        let anchor = rec
            .settled_active_anchor
            .as_deref()
            .and_then(SettledActiveAnchor::from_wire)
            .or_else(|| {
                if rec.settled_while_working {
                    activity
                        .active_anchor()
                        .or(Some(SettledActiveAnchor::Working))
                } else {
                    None
                }
            });

        // Respect explicit additive `shelf` when consistent with fields, otherwise normalize by precedence.
        let normalized_shelf = match rec.shelf.as_deref() {
            Some("archived") if rec.archived_at.is_some() => ShelfState::Archived {
                archived_at: rec.archived_at.unwrap(),
                settled_at: rec.settled_at.unwrap_or_else(|| rec.archived_at.unwrap()),
            },
            Some("snoozed") if rec.snoozed_until.is_some() => ShelfState::Snoozed {
                snoozed_at: rec
                    .snoozed_at
                    .unwrap_or_else(|| rec.updated_at.max(rec.created_at)),
                until_ms: rec.snoozed_until.unwrap(),
                while_active: anchor,
            },
            Some("settled") if rec.settled => ShelfState::Settled {
                settled_at: rec
                    .settled_at
                    .unwrap_or_else(|| rec.updated_at.max(rec.created_at)),
                reason: rec
                    .settled_reason
                    .clone()
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| "manual".to_string()),
                while_active: anchor,
            },
            Some("pinned") if rec.pinned_at.is_some() => ShelfState::Pinned {
                pinned_at: rec.pinned_at.unwrap(),
            },
            Some("active")
                if rec.archived_at.is_none()
                    && rec.snoozed_until.is_none()
                    && !rec.settled
                    && rec.pinned_at.is_none() =>
            {
                ShelfState::Active {
                    woke_from_snooze: rec.woke_from_snooze,
                }
            }
            _ => {
                if let Some(archived_at) = rec.archived_at {
                    ShelfState::Archived {
                        archived_at,
                        settled_at: rec.settled_at.unwrap_or(archived_at),
                    }
                } else if let Some(until_ms) = rec.snoozed_until {
                    ShelfState::Snoozed {
                        snoozed_at: rec
                            .snoozed_at
                            .unwrap_or_else(|| rec.updated_at.max(rec.created_at)),
                        until_ms,
                        while_active: anchor,
                    }
                } else if rec.settled {
                    ShelfState::Settled {
                        settled_at: rec
                            .settled_at
                            .unwrap_or_else(|| rec.updated_at.max(rec.created_at)),
                        reason: rec
                            .settled_reason
                            .clone()
                            .filter(|s| !s.is_empty())
                            .unwrap_or_else(|| "manual".to_string()),
                        while_active: anchor,
                    }
                } else if let Some(pinned_at) = rec.pinned_at {
                    ShelfState::Pinned { pinned_at }
                } else {
                    ShelfState::Active {
                        woke_from_snooze: rec.woke_from_snooze,
                    }
                }
            }
        };

        let dormant = if rec.unloaded {
            let u_at = rec
                .unloaded_at
                .unwrap_or_else(|| rec.updated_at.max(rec.created_at));
            DormantState::Dormant { unloaded_at: u_at }
        } else {
            DormantState::Live
        };

        let unread = match normalized_shelf {
            ShelfState::Settled { .. } | ShelfState::Archived { .. } => false,
            _ => rec.unread,
        };
        let seen_turn = match normalized_shelf {
            ShelfState::Settled { .. } | ShelfState::Archived { .. } => {
                rec.seen_turn.max(rec.last_turn)
            }
            _ => rec.seen_turn,
        };

        Self {
            id: rec.id.clone(),
            space_id: rec.space_id.clone(),
            title: rec.title.clone(),
            title_source: if rec.title_source == "manual" {
                "manual".into()
            } else {
                "auto".into()
            },
            last_seen_tab_name: rec._last_seen_tab_name.clone(),
            jsonl_title: rec.jsonl_title.clone(),
            jsonl_title_checked_at: rec.jsonl_title_checked_at,
            session_discovery_checked_at: rec.session_discovery_checked_at,
            created_at: rec.created_at,
            updated_at: rec.updated_at,
            last_activity_at: rec.last_activity_at,
            shelf: normalized_shelf,
            activity,
            working_left_at: rec.working_left_at,
            dormant,
            seen_turn,
            last_turn: rec.last_turn,
            turn_starts: rec.turn_starts,
            unread,
            snapshot: rec.snapshot.clone(),
            last_known_agent: rec.last_known_agent.clone(),
            live_agent: rec.live_agent.clone(),
            live_session_id: rec.live_session_id.clone(),
            live_session_file: rec.live_session_file.clone(),
            agent_started_at_ms: rec.agent_started_at_ms,
            revision: rec.revision,
        }
    }

    pub fn to_record(&self) -> ThreadRecord {
        let (
            settled,
            settled_at,
            settled_reason,
            settled_while_working,
            settled_active_anchor,
            snoozed_until,
            snoozed_at,
            woke_from_snooze,
            pinned_at,
            archived_at,
        ) = match &self.shelf {
            ShelfState::Active { woke_from_snooze } => (
                false,
                None,
                None,
                false,
                None,
                None,
                None,
                *woke_from_snooze,
                None,
                None,
            ),
            ShelfState::Pinned { pinned_at } => (
                false,
                None,
                None,
                false,
                None,
                None,
                None,
                false,
                Some(*pinned_at),
                None,
            ),
            ShelfState::Settled {
                settled_at,
                reason,
                while_active,
            } => (
                true,
                Some(*settled_at),
                Some(reason.clone()),
                while_active.is_some(),
                while_active.map(|a| a.as_wire().to_string()),
                None,
                None,
                false,
                None,
                None,
            ),
            ShelfState::Snoozed {
                snoozed_at,
                until_ms,
                while_active,
            } => (
                false,
                None,
                None,
                false,
                while_active.map(|a| a.as_wire().to_string()),
                Some(*until_ms),
                Some(*snoozed_at),
                false,
                None,
                None,
            ),
            ShelfState::Archived {
                archived_at,
                settled_at,
            } => (
                true,
                Some(*settled_at),
                Some("manual".to_string()),
                false,
                None,
                None,
                None,
                false,
                None,
                Some(*archived_at),
            ),
        };

        let (working_since, working_left_at) = match &self.activity {
            ActivityState::Working { since_ms, .. } => (Some(*since_ms), self.working_left_at),
            _ => (None, None),
        };

        let (unloaded, unloaded_at, dormant_pane_synced, pending_close_panes) = match &self.dormant
        {
            DormantState::Live => (false, None, true, Vec::new()),
            DormantState::Dormant { unloaded_at } => (true, Some(*unloaded_at), true, Vec::new()),
        };

        ThreadRecord {
            id: self.id.clone(),
            space_id: self.space_id.clone(),
            title: self.title.clone(),
            title_source: self.title_source.clone(),
            _last_seen_tab_name: self.last_seen_tab_name.clone(),
            jsonl_title: self.jsonl_title.clone(),
            jsonl_title_checked_at: self.jsonl_title_checked_at,
            session_discovery_checked_at: self.session_discovery_checked_at,
            created_at: self.created_at,
            updated_at: self.updated_at,
            last_activity_at: self.last_activity_at,
            last_status: self.activity.as_legacy_status().to_string(),
            working_since,
            working_left_at,
            settled,
            settled_at,
            settled_reason,
            settled_while_working,
            snoozed_until,
            snoozed_at,
            woke_from_snooze,
            pinned_at,
            archived_at,
            seen_turn: self.seen_turn,
            last_turn: self.last_turn,
            turn_starts: self.turn_starts,
            unread: self.unread,
            unloaded,
            unloaded_at,
            dormant_pane_synced,
            pending_close_panes,
            snapshot: self.snapshot.clone(),
            shelf: Some(self.shelf.as_wire().to_string()),
            settled_active_anchor,
            status_kind: self.activity.status_kind().map(str::to_string),
            status_msg: self.activity.status_msg().map(str::to_string),
            status_progress: self.activity.status_progress(),
            last_known_agent: self.last_known_agent.clone(),
            live_agent: self.live_agent.clone(),
            live_session_id: self.live_session_id.clone(),
            live_session_file: self.live_session_file.clone(),
            agent_started_at_ms: self.agent_started_at_ms,
            revision: self.revision,
            // Owned by `thread_pending_prs`; the store fills it in when it loads or sends the record.
            tracked_prs: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ThreadEffect {
    FinishedWorking,
    AutoUnload { force: bool },
}

#[derive(Clone, Debug)]
pub struct TransitionCtx {
    pub now_ms: i64,
    pub working_hysteresis_ms: i64,
    pub snooze_wake_policy: SnoozeWakePolicy,
}

#[derive(Clone, Debug)]
pub struct TransitionOutcome {
    pub next: ThreadState,
    pub changed: bool,
    pub effects: Vec<ThreadEffect>,
}

/// Persisted live session claim resolved for hookless/live agents (`F-12`).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LiveSessionClaim {
    pub agent: Option<String>,
    pub session_id: Option<String>,
    pub session_file: Option<String>,
    pub started_at_ms: Option<i64>,
}

#[derive(Clone, Debug, Default)]
pub struct RuntimeTickInput {
    pub space_id: String,
    pub tab_active: bool,
    pub live_activity: Option<ActivityState>,
    pub max_turn: i64,
    /// A terminal in this tab started a new agent turn since the reconciler last observed it.
    /// Computed per terminal, so a turn in one pane is not hidden by another pane's status.
    pub turn_started: bool,
    pub has_live_term: bool,
    pub has_dormant_pane: bool,
    pub has_keep_dormant: bool,
    pub all_panes_detached: bool,
    pub recovered_snapshot: Option<ThreadSnapshot>,
    pub desired_title: Option<(String, String)>, // (title, title_source)
    pub last_seen_tab_name: Option<String>,
    pub clear_jsonl_title: bool,
    pub last_known_agent: Option<String>,
    pub live_claim: Option<LiveSessionClaim>,
    pub clear_live_claim: bool,
    pub has_active_children: bool,
    pub has_attention_children: bool,
    pub has_new_unsettled_child: bool,
    pub child_failed: bool,
}

#[derive(Clone, Debug)]
pub enum ThreadEvent {
    Pin {
        pinned: bool,
    },
    Settle {
        settled: bool,
        reason: Option<String>,
        live_activity: Option<ActivityState>,
        live_turn: Option<i64>,
        children_active: bool,
    },
    Snooze {
        until_ms: i64,
        auto_unload_if_idle: bool,
        live_activity: Option<ActivityState>,
        live_turn: Option<i64>,
        children_active: bool,
    },
    Wake,
    DismissWoke,
    MarkUnread {
        unread: bool,
    },
    MarkSeen {
        seen_turn: i64,
    },
    Rename {
        title: Option<String>,
        synced_tab_name: Option<String>,
    },
    Archive {
        archived: bool,
        live_activity: Option<ActivityState>,
        has_live_children: bool,
    },
    Unload {
        snapshot: ThreadSnapshot,
        force: bool,
        live_activity: Option<ActivityState>,
        has_live_children: bool,
    },
    #[cfg(test)]
    Resume {
        fallback_snapshot: Option<ThreadSnapshot>,
        home_cwd: String,
        extra_panes: Vec<SecondaryPaneSnapshot>,
    },
    CompoundResume {
        unsettle: bool,
        unarchive: bool,
        wake: bool,
        pin: bool,
        preserve_woke: bool,
        space_id: Option<String>,
        fallback_snapshot: Option<ThreadSnapshot>,
        home_cwd: String,
        extra_panes: Vec<SecondaryPaneSnapshot>,
    },
    SnoozeExpired,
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
    RuntimeTick(RuntimeTickInput),
}

/// Validates compound `resume_if_unloaded` shelf flags before mutating external state.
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

fn fields_semantically_equal(a: &ThreadState, b: &ThreadState) -> bool {
    a.id == b.id
        && a.space_id == b.space_id
        && a.title == b.title
        && a.title_source == b.title_source
        && a.last_seen_tab_name == b.last_seen_tab_name
        && a.jsonl_title == b.jsonl_title
        && a.jsonl_title_checked_at == b.jsonl_title_checked_at
        && a.session_discovery_checked_at == b.session_discovery_checked_at
        && a.last_activity_at == b.last_activity_at
        && a.shelf == b.shelf
        && a.activity == b.activity
        && a.working_left_at == b.working_left_at
        && a.dormant == b.dormant
        && a.seen_turn == b.seen_turn
        && a.last_turn == b.last_turn
        && a.turn_starts == b.turn_starts
        && a.unread == b.unread
        && a.snapshot == b.snapshot
        && a.last_known_agent == b.last_known_agent
        && a.live_agent == b.live_agent
        && a.live_session_id == b.live_session_id
        && a.live_session_file == b.live_session_file
        && a.agent_started_at_ms == b.agent_started_at_ms
}

pub fn merge_resume_snapshot(
    tab_id: &str,
    existing: Option<&ThreadSnapshot>,
    fallback: Option<&ThreadSnapshot>,
    title_fallback: &str,
    home_cwd: &str,
    now_ms: i64,
    extra_panes: Vec<SecondaryPaneSnapshot>,
) -> ThreadSnapshot {
    let mut snap = existing.cloned().unwrap_or_else(|| ThreadSnapshot {
        tab_id: tab_id.to_string(),
        agent: "shell".to_string(),
        machine: None,
        session_id: String::new(),
        pending_session_id: None,
        session_file: String::new(),
        session_file_exists: false,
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
        if snap.session_id.trim().is_empty() && !fb.session_id.trim().is_empty() {
            snap.session_id = fb.session_id.clone();
        }
        if snap
            .pending_session_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_none()
        {
            if let Some(psid) = fb.pending_session_id.as_deref().map(str::trim).filter(|s| {
                !s.is_empty()
                    && *s != snap.session_id.trim()
                    && (snap.session_id.trim().is_empty()
                        || fb.session_id.trim() == snap.session_id.trim())
            }) {
                snap.pending_session_id = Some(psid.to_string());
            }
        }
        if snap.session_file.trim().is_empty() && !fb.session_file.trim().is_empty() {
            snap.session_file = fb.session_file.clone();
            snap.session_file_exists = fb.session_file_exists;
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

/// Pure, zero-I/O state transition engine for a single thread.
pub fn apply_event(
    state: &ThreadState,
    event: ThreadEvent,
    ctx: &TransitionCtx,
) -> Result<TransitionOutcome, DomainError> {
    let mut next = state.clone();
    let mut effects = Vec::new();
    let mut preserve_updated_at = false;
    let now = ctx.now_ms;

    match event {
        ThreadEvent::Pin { pinned } => {
            if pinned {
                next.shelf = ShelfState::Pinned { pinned_at: now };
            } else if matches!(state.shelf, ShelfState::Pinned { .. }) {
                next.shelf = ShelfState::Active {
                    woke_from_snooze: false,
                };
            }
        }
        ThreadEvent::Settle {
            settled,
            reason,
            live_activity,
            live_turn,
            children_active,
        } => {
            if settled {
                if let Some(act) = live_activity {
                    if !matches!(act, ActivityState::Idle) {
                        next.activity = act;
                        next.working_left_at = None;
                    }
                }
                if let Some(turn) = live_turn {
                    if turn > next.last_turn {
                        next.last_turn = turn;
                    }
                }
                let anchor = next
                    .activity
                    .active_anchor()
                    .or_else(|| children_active.then_some(SettledActiveAnchor::ChildWorking));
                next.shelf = ShelfState::Settled {
                    settled_at: now,
                    reason: reason
                        .filter(|s| !s.trim().is_empty())
                        .unwrap_or_else(|| "manual".to_string()),
                    while_active: anchor,
                };
                next.unread = false;
                next.seen_turn = next.seen_turn.max(next.last_turn);
            } else if matches!(
                state.shelf,
                ShelfState::Settled { .. }
                    | ShelfState::Active {
                        woke_from_snooze: true
                    }
            ) {
                next.shelf = ShelfState::Active {
                    woke_from_snooze: false,
                };
            }
        }
        ThreadEvent::Snooze {
            until_ms,
            auto_unload_if_idle,
            live_activity,
            live_turn,
            children_active,
        } => {
            if let Some(act) = live_activity {
                if !matches!(act, ActivityState::Idle) {
                    next.activity = act;
                    next.working_left_at = None;
                }
            }
            if let Some(turn) = live_turn {
                if turn > next.last_turn {
                    next.last_turn = turn;
                }
            }
            let anchor = next
                .activity
                .snooze_anchor()
                .or_else(|| children_active.then_some(SettledActiveAnchor::ChildWorking));
            next.shelf = ShelfState::Snoozed {
                snoozed_at: now,
                until_ms,
                while_active: anchor,
            };
            if auto_unload_if_idle {
                effects.push(ThreadEffect::AutoUnload { force: false });
            }
        }
        ThreadEvent::Wake => match state.shelf {
            ShelfState::Snoozed { .. }
            | ShelfState::Settled { .. }
            | ShelfState::Active {
                woke_from_snooze: true,
            } => {
                next.shelf = ShelfState::Active {
                    woke_from_snooze: false,
                };
            }
            ShelfState::Active {
                woke_from_snooze: false,
            }
            | ShelfState::Pinned { .. }
            | ShelfState::Archived { .. } => {}
        },
        ThreadEvent::DismissWoke => {
            if let ShelfState::Active {
                woke_from_snooze: true,
            } = state.shelf
            {
                next.shelf = ShelfState::Active {
                    woke_from_snooze: false,
                };
            }
        }
        ThreadEvent::MarkUnread { unread } => {
            next.unread = unread;
            if !unread {
                next.seen_turn = next.seen_turn.max(next.last_turn);
            }
        }
        ThreadEvent::MarkSeen { seen_turn } => {
            preserve_updated_at = true;
            let target_seen = seen_turn.max(state.last_turn);
            if !state.unread && state.seen_turn >= target_seen {
                return Ok(TransitionOutcome {
                    next: state.clone(),
                    changed: false,
                    effects,
                });
            }
            next.unread = false;
            next.seen_turn = target_seen;
        }
        ThreadEvent::Rename {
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
        ThreadEvent::Archive {
            archived,
            live_activity,
            has_live_children,
        } => {
            if archived {
                if let Some(act) = live_activity {
                    next.activity = act;
                    next.working_left_at = None;
                }
                if next.activity.is_busy_for_archive() || has_live_children {
                    return Err(DomainError::ThreadBusy);
                }
                let preserved_settled = match state.shelf {
                    ShelfState::Settled { settled_at, .. }
                    | ShelfState::Archived { settled_at, .. } => settled_at,
                    _ => now,
                };
                next.shelf = ShelfState::Archived {
                    archived_at: now,
                    settled_at: preserved_settled,
                };
                next.working_left_at = None;
                next.unread = false;
                next.seen_turn = next.seen_turn.max(next.last_turn);
                if !state.dormant.is_unloaded() {
                    effects.push(ThreadEffect::AutoUnload { force: true });
                }
            } else if matches!(state.shelf, ShelfState::Archived { .. }) {
                next.shelf = ShelfState::Active {
                    woke_from_snooze: false,
                };
            }
        }
        ThreadEvent::Unload {
            snapshot,
            force,
            live_activity,
            has_live_children,
        } => {
            let eff_activity = live_activity.as_ref().unwrap_or(&state.activity);
            if has_live_children || (!force && eff_activity.is_busy_for_archive()) {
                return Ok(TransitionOutcome {
                    next: state.clone(),
                    changed: false,
                    effects,
                });
            }
            if let Some(la) = live_activity {
                next.activity = la;
            }
            if !snapshot.agent.is_empty() && snapshot.agent != "shell" {
                next.last_known_agent = Some(snapshot.agent.clone());
            } else if snapshot.agent == "shell" {
                next.last_known_agent = None;
            }
            next.snapshot = Some(snapshot);
            next.working_left_at = None;
            next.live_agent = None;
            next.live_session_id = None;
            next.live_session_file = None;
            next.agent_started_at_ms = None;
            next.dormant = DormantState::Dormant { unloaded_at: now };
        }
        #[cfg(test)]
        ThreadEvent::Resume {
            fallback_snapshot,
            home_cwd,
            extra_panes,
        } => {
            apply_compound_resume_into(
                &mut next,
                now,
                false,
                true,
                false,
                false,
                false,
                None,
                fallback_snapshot.as_ref(),
                &home_cwd,
                extra_panes,
            );
        }
        ThreadEvent::CompoundResume {
            unsettle,
            unarchive,
            wake,
            pin,
            preserve_woke,
            space_id,
            fallback_snapshot,
            home_cwd,
            extra_panes,
        } => {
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
        ThreadEvent::SnoozeExpired => {
            if let ShelfState::Snoozed { until_ms, .. } = state.shelf {
                if until_ms <= now {
                    next.shelf = ShelfState::Active {
                        woke_from_snooze: true,
                    };
                }
            }
        }
        ThreadEvent::AutoSettle { reason } => {
            if matches!(state.shelf, ShelfState::Active { .. }) {
                next.shelf = ShelfState::Settled {
                    settled_at: now,
                    reason,
                    while_active: state.activity.active_anchor(),
                };
                next.unread = false;
                next.seen_turn = next.seen_turn.max(next.last_turn);
            }
        }
        ThreadEvent::CleanupArchive => {
            if let ShelfState::Settled { settled_at, .. } = state.shelf {
                next.shelf = ShelfState::Archived {
                    archived_at: now,
                    settled_at,
                };
                next.working_left_at = None;
                next.unread = false;
                next.seen_turn = next.seen_turn.max(next.last_turn);
            }
        }
        ThreadEvent::RuntimeTick(tick) => {
            if !tick.space_id.is_empty() && next.space_id != tick.space_id {
                next.space_id = tick.space_id;
            }
            if let Some(seen) = tick.last_seen_tab_name {
                next.last_seen_tab_name = seen;
            }
            if tick.clear_jsonl_title && !next.jsonl_title.is_empty() {
                next.jsonl_title.clear();
            }
            if let Some((t, src)) = tick.desired_title {
                if (src == "manual" || next.title_source != "manual") && !t.is_empty() {
                    next.title = t;
                    if !src.is_empty() {
                        next.title_source = src;
                    }
                }
            }

            let is_archived = matches!(next.shelf, ShelfState::Archived { .. });

            // Dormant pane reconciliation runs first so live agent cleanup below sees resumed state immediately.
            if tick.has_live_term && next.dormant.is_unloaded() {
                next.dormant = DormantState::Live;
            } else if !tick.has_live_term && tick.has_dormant_pane {
                let u_at = next.dormant.unloaded_at().unwrap_or(now);
                if next.snapshot.is_none() {
                    if let Some(recov) = tick.recovered_snapshot {
                        next.snapshot = Some(recov);
                    }
                }
                if (tick.has_keep_dormant && tick.all_panes_detached)
                    || matches!(next.dormant, DormantState::Live)
                {
                    next.dormant = DormantState::Dormant { unloaded_at: u_at };
                }
            }

            if !next.dormant.is_unloaded() {
                if let Some(ag) = tick.last_known_agent {
                    let clean = ag.trim();
                    if clean == "shell" {
                        next.last_known_agent = None;
                        next.live_agent = None;
                        next.live_session_id = None;
                        next.live_session_file = None;
                        next.agent_started_at_ms = None;
                    } else if !clean.is_empty() {
                        next.last_known_agent = Some(clean.to_string());
                    }
                }
                if tick.clear_live_claim {
                    next.live_agent = None;
                    next.live_session_id = None;
                    next.live_session_file = None;
                    next.agent_started_at_ms = None;
                } else if let Some(claim) = tick.live_claim {
                    next.live_agent = claim.agent;
                    next.live_session_id = claim.session_id;
                    next.live_session_file = claim.session_file;
                    next.agent_started_at_ms = claim.started_at_ms;
                }
            }

            // Archived threads ignore background activity / unread / auto-wake transitions.
            if !is_archived {
                if tick.turn_started {
                    next.turn_starts = next.turn_starts.saturating_add(1);
                    if matches!(
                        next.shelf,
                        ShelfState::Active {
                            woke_from_snooze: true
                        }
                    ) {
                        next.shelf = ShelfState::Active {
                            woke_from_snooze: false,
                        };
                    }
                }
                if let Some(live_act) = tick.live_activity {
                    let sig_anchor = live_act.active_anchor();
                    // Check shelf active anchor / auto-unsettle / snooze auto-wake
                    match next.shelf.clone() {
                        ShelfState::Settled {
                            settled_at,
                            while_active,
                            reason,
                        } => {
                            if tick.has_attention_children
                                || tick.child_failed
                                || tick.has_new_unsettled_child
                            {
                                next.shelf = ShelfState::Active {
                                    woke_from_snooze: false,
                                };
                            } else if while_active == Some(SettledActiveAnchor::ChildWorking) {
                                if sig_anchor.is_some() {
                                    next.shelf = ShelfState::Active {
                                        woke_from_snooze: false,
                                    };
                                } else if !tick.has_active_children {
                                    next.shelf = ShelfState::Settled {
                                        settled_at,
                                        reason,
                                        while_active: None,
                                    };
                                }
                            } else if let Some(sig_anc) = sig_anchor {
                                let new_run_after_settle = match (&live_act, while_active) {
                                    (
                                        ActivityState::Working { since_ms, .. },
                                        Some(SettledActiveAnchor::Working),
                                    ) => {
                                        (!next.activity.is_working() && *since_ms > settled_at)
                                            || tick.max_turn > next.last_turn
                                    }
                                    _ => false,
                                };
                                let same_anchor =
                                    while_active == Some(sig_anc) && !new_run_after_settle;
                                if !same_anchor {
                                    next.shelf = ShelfState::Active {
                                        woke_from_snooze: false,
                                    };
                                }
                            } else if tick.has_active_children {
                                if while_active.is_some() {
                                    next.shelf = ShelfState::Settled {
                                        settled_at,
                                        reason,
                                        while_active: Some(SettledActiveAnchor::ChildWorking),
                                    };
                                } else {
                                    next.shelf = ShelfState::Active {
                                        woke_from_snooze: false,
                                    };
                                }
                            } else if while_active.is_some()
                                && !matches!(next.activity, ActivityState::Working { .. })
                            {
                                next.shelf = ShelfState::Settled {
                                    settled_at,
                                    reason,
                                    while_active: None,
                                };
                            }
                        }
                        ShelfState::Snoozed {
                            snoozed_at,
                            until_ms,
                            while_active,
                        } => {
                            let live_snooze_anchor = live_act.snooze_anchor();
                            let parent_new_escalation = matches!(
                                live_act,
                                ActivityState::Blocked { .. } | ActivityState::Failed { .. }
                            ) && while_active != live_snooze_anchor;
                            let child_new_escalation =
                                tick.has_attention_children || tick.child_failed;
                            if ctx.snooze_wake_policy == SnoozeWakePolicy::OnEscalation
                                && (parent_new_escalation || child_new_escalation)
                            {
                                next.shelf = ShelfState::Active {
                                    woke_from_snooze: true,
                                };
                            } else {
                                let next_anchor =
                                    if matches!(live_act, ActivityState::Working { .. }) {
                                        Some(SettledActiveAnchor::Working)
                                    } else if live_snooze_anchor.is_some()
                                        && while_active == live_snooze_anchor
                                    {
                                        live_snooze_anchor
                                    } else if tick.has_active_children && while_active.is_some() {
                                        Some(SettledActiveAnchor::ChildWorking)
                                    } else if matches!(next.activity, ActivityState::Working { .. })
                                        && while_active == Some(SettledActiveAnchor::Working)
                                    {
                                        Some(SettledActiveAnchor::Working)
                                    } else {
                                        None
                                    };
                                if next_anchor != while_active {
                                    next.shelf = ShelfState::Snoozed {
                                        snoozed_at,
                                        until_ms,
                                        while_active: next_anchor,
                                    };
                                }
                            }
                        }
                        ShelfState::Active {
                            woke_from_snooze: true,
                        } if matches!(live_act, ActivityState::Working { .. }) => {
                            let restoring_after_resume = tick.max_turn == 0
                                && next.agent_started_at_ms.is_some_and(|s| {
                                    now.saturating_sub(s) < RESUME_RESTORE_WOKE_GRACE_MS
                                });
                            if !restoring_after_resume {
                                next.shelf = ShelfState::Active {
                                    woke_from_snooze: false,
                                };
                            }
                        }
                        _ => {}
                    }

                    // Hysteresis logic:
                    // - Working -> Blocked(*) | Failed: 0ms hysteresis, NO FinishedWorking, NO unread=true
                    // - Working -> Idle | Done | PlanReady: apply working_hysteresis_ms
                    match live_act {
                        ActivityState::Working {
                            since_ms,
                            progress,
                            msg,
                        } => {
                            let new_since = match next.activity {
                                ActivityState::Working { since_ms: cur, .. } => cur,
                                _ => since_ms,
                            };
                            next.activity = ActivityState::Working {
                                since_ms: new_since,
                                progress,
                                msg,
                            };
                            next.working_left_at = None;
                            if next.unread {
                                next.unread = false;
                            }
                        }
                        ActivityState::Blocked { .. } | ActivityState::Failed { .. } => {
                            if next.activity != live_act {
                                next.activity = live_act;
                                next.working_left_at = None;
                                next.last_activity_at = now;
                            }
                        }
                        target_non_working => {
                            if next.activity.is_working() {
                                let left_at = match next.working_left_at {
                                    Some(ts) => ts,
                                    None => {
                                        next.working_left_at = Some(now);
                                        now
                                    }
                                };
                                if now - left_at >= ctx.working_hysteresis_ms.max(0) {
                                    next.activity = target_non_working;
                                    next.working_left_at = None;
                                    next.last_activity_at = now;
                                    clear_shelved_anchor_after_working(
                                        &mut next.shelf,
                                        tick.has_active_children,
                                    );
                                    effects.push(ThreadEffect::FinishedWorking);
                                    if !tick.tab_active
                                        && !matches!(
                                            next.shelf,
                                            ShelfState::Settled { .. }
                                                | ShelfState::Archived { .. }
                                        )
                                    {
                                        next.unread = true;
                                    }
                                }
                            } else if next.activity != target_non_working {
                                next.activity = target_non_working;
                                next.working_left_at = None;
                                next.last_activity_at = now;
                                clear_shelved_anchor_after_working(
                                    &mut next.shelf,
                                    tick.has_active_children,
                                );
                            }
                        }
                    }
                }

                if tick.max_turn > next.last_turn {
                    next.last_turn = tick.max_turn;
                    next.last_activity_at = now;
                    if tick.tab_active
                        || matches!(
                            next.shelf,
                            ShelfState::Settled { .. } | ShelfState::Archived { .. }
                        )
                    {
                        next.seen_turn = tick.max_turn;
                        next.unread = false;
                    } else if !matches!(
                        next.activity,
                        ActivityState::Working { .. }
                            | ActivityState::Blocked { .. }
                            | ActivityState::Failed { .. }
                    ) {
                        next.unread = true;
                    }
                }
                if (tick.tab_active
                    || matches!(
                        next.shelf,
                        ShelfState::Settled { .. } | ShelfState::Archived { .. }
                    ))
                    && next.unread
                {
                    next.unread = false;
                    next.seen_turn = next.seen_turn.max(next.last_turn);
                }
            }
        }
        ThreadEvent::EnrichTitle {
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
            if let Some(t) = title {
                if !t.trim().is_empty() {
                    next.title = t;
                }
            }
            next.jsonl_title_checked_at = jsonl_title_checked_at;
            if let Some(sd) = session_discovery_checked_at {
                next.session_discovery_checked_at = sd;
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
    next: &mut ThreadState,
    now: i64,
    unsettle: bool,
    unarchive: bool,
    wake: bool,
    pin: bool,
    preserve_woke: bool,
    space_id: Option<String>,
    fallback_snapshot: Option<&ThreadSnapshot>,
    home_cwd: &str,
    extra_panes: Vec<SecondaryPaneSnapshot>,
) {
    if let Some(sid) = space_id {
        let clean_sid = sid.trim();
        if !clean_sid.is_empty() {
            next.space_id = clean_sid.to_string();
        }
    }

    // Apply shelf transitions first cleanly before clearing dormant/activity timers.
    if pin {
        next.shelf = ShelfState::Pinned { pinned_at: now };
    } else if (unsettle && matches!(next.shelf, ShelfState::Settled { .. }))
        || (wake
            && matches!(
                next.shelf,
                ShelfState::Snoozed { .. }
                    | ShelfState::Settled { .. }
                    | ShelfState::Active {
                        woke_from_snooze: true
                    }
            ))
        || (!preserve_woke
            && matches!(
                next.shelf,
                ShelfState::Active {
                    woke_from_snooze: true
                }
            ))
        || matches!(next.shelf, ShelfState::Archived { .. })
    {
        next.shelf = ShelfState::Active {
            woke_from_snooze: false,
        };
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
        next.agent_started_at_ms = Some(now);
        if !merged.session_id.trim().is_empty() || !merged.session_file.trim().is_empty() {
            next.live_agent = Some(merged.agent.clone());
            next.live_session_id =
                (!merged.session_id.trim().is_empty()).then(|| merged.session_id.clone());
            next.live_session_file =
                (!merged.session_file.trim().is_empty()).then(|| merged.session_file.clone());
        } else {
            next.live_agent = None;
            next.live_session_id = None;
            next.live_session_file = None;
        }
    } else {
        next.last_known_agent = None;
        next.agent_started_at_ms = None;
        next.live_agent = None;
        next.live_session_id = None;
        next.live_session_file = None;
    }
    next.snapshot = Some(merged);
    next.dormant = DormantState::Live;
    next.activity = ActivityState::Idle;
    next.working_left_at = None;
    next.last_activity_at = now;
    if unsettle || unarchive {
        next.unread = false;
        next.seen_turn = next.seen_turn.max(next.last_turn);
    }
}

fn clear_shelved_anchor_after_working(shelf: &mut ShelfState, has_active_children: bool) {
    let fallback = has_active_children.then_some(SettledActiveAnchor::ChildWorking);
    match shelf {
        ShelfState::Settled { while_active, .. } => {
            *while_active = if while_active.is_some() {
                fallback
            } else {
                None
            };
        }
        ShelfState::Snoozed { while_active, .. }
            if *while_active == Some(SettledActiveAnchor::Working) =>
        {
            *while_active = fallback;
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
        }
    }

    fn ctx_on_escalation(now_ms: i64) -> TransitionCtx {
        TransitionCtx {
            now_ms,
            working_hysteresis_ms: 2000,
            snooze_wake_policy: SnoozeWakePolicy::OnEscalation,
        }
    }

    #[test]
    fn strip_ansi_and_controls_cleans_sgr_osc_cr_erase_and_bel() {
        assert_eq!(
            strip_ansi_and_controls("\x1b[1;34m>\x1b[0m Running git status\r\x1b[Kdone"),
            "done"
        );
        assert_eq!(
            strip_ansi_and_controls("\x1b]0;Window Title\x07\x1b[33mwarning:\x1b[0m unused var"),
            "warning: unused var"
        );
        assert_eq!(
            strip_ansi_and_controls("\x1b[31merror[E001]\x1b[0m something\x07beep"),
            "error[E001] somethingbeep"
        );
        assert_eq!(strip_ansi_and_controls("a\tb\x01c"), "a   bc");

        let many: Vec<String> = (1..=20)
            .map(|i| format!("\x1b[32mline {}\x1b[0m", i))
            .collect();
        let cleaned = sanitize_preview_lines(&many.join("\n"), DORMANT_PREVIEW_LINE_CAP);
        assert_eq!(cleaned.len(), 14);
        assert_eq!(cleaned[0], "line 7");
        assert_eq!(cleaned[13], "line 20");
    }

    #[test]
    fn shelf_mutual_exclusion_holds_across_all_transitions() {
        let mut st = ThreadState::new_default("tb-1", 100);
        // Archive -> Pin must clear Archive cleanly
        let arch_out = apply_event(
            &st,
            ThreadEvent::Archive {
                archived: true,
                live_activity: None,
                has_live_children: false,
            },
            &ctx(200),
        )
        .unwrap();
        assert_eq!(
            arch_out.effects,
            vec![ThreadEffect::AutoUnload { force: true }]
        );
        st = arch_out.next;
        assert!(matches!(st.shelf, ShelfState::Archived { .. }));

        st = apply_event(&st, ThreadEvent::Pin { pinned: true }, &ctx(300))
            .unwrap()
            .next;
        assert!(matches!(st.shelf, ShelfState::Pinned { pinned_at: 300 }));
        let rec = st.to_record();
        assert_eq!(rec.archived_at, None);
        assert!(!rec.settled);
        assert_eq!(rec.snoozed_until, None);
        assert_eq!(rec.pinned_at, Some(300));

        // Archive rejects busy live_activity even if stored state was idle
        let busy_live = apply_event(
            &st,
            ThreadEvent::Archive {
                archived: true,
                live_activity: Some(ActivityState::Working {
                    since_ms: 350,
                    progress: Some(50),
                    msg: Some("compiling".into()),
                }),
                has_live_children: false,
            },
            &ctx(380),
        );
        assert_eq!(busy_live.unwrap_err(), DomainError::ThreadBusy);

        // Archive rejects busy state
        st.activity = ActivityState::Working {
            since_ms: 350,
            progress: Some(50),
            msg: Some("compiling".into()),
        };
        let busy_err = apply_event(
            &st,
            ThreadEvent::Archive {
                archived: true,
                live_activity: None,
                has_live_children: false,
            },
            &ctx(400),
        );
        assert_eq!(busy_err.unwrap_err(), DomainError::ThreadBusy);
    }

    #[test]
    fn settled_active_anchor_distinguishes_working_and_blocked() {
        let mut st = ThreadState::new_default("tb-anchor", 100);
        st.activity = ActivityState::Working {
            since_ms: 100,
            progress: None,
            msg: None,
        };
        // Settle while Working -> captures SettledActiveAnchor::Working
        st = apply_event(
            &st,
            ThreadEvent::Settle {
                settled: true,
                reason: Some("manual".into()),
                live_activity: None,
                live_turn: None,
                children_active: false,
            },
            &ctx(200),
        )
        .unwrap()
        .next;
        assert!(matches!(
            st.shelf,
            ShelfState::Settled {
                while_active: Some(SettledActiveAnchor::Working),
                ..
            }
        ));

        // Staying Working -> stays Settled
        st = apply_event(
            &st,
            ThreadEvent::RuntimeTick(RuntimeTickInput {
                live_activity: Some(ActivityState::Working {
                    since_ms: 100,
                    progress: Some(80),
                    msg: None,
                }),
                ..Default::default()
            }),
            &ctx(300),
        )
        .unwrap()
        .next;
        assert!(matches!(st.shelf, ShelfState::Settled { .. }));

        // Working -> Blocked(Permission): MUST immediately unsettle & 0ms hysteresis (no unread!)
        let out = apply_event(
            &st,
            ThreadEvent::RuntimeTick(RuntimeTickInput {
                live_activity: Some(ActivityState::Blocked {
                    kind: BlockedKind::Permission,
                    progress: None,
                    msg: Some("Allow bash?".into()),
                }),
                max_turn: 2,
                ..Default::default()
            }),
            &ctx(400),
        )
        .unwrap();
        assert!(matches!(
            out.next.shelf,
            ShelfState::Active {
                woke_from_snooze: false
            }
        ));
        assert!(matches!(
            out.next.activity,
            ActivityState::Blocked {
                kind: BlockedKind::Permission,
                ..
            }
        ));
        assert!(!out.next.unread);
        assert!(out.effects.is_empty());

        // Now settle while Blocked(Permission)
        let st_b = apply_event(
            &out.next,
            ThreadEvent::Settle {
                settled: true,
                reason: None,
                live_activity: None,
                live_turn: None,
                children_active: false,
            },
            &ctx(500),
        )
        .unwrap()
        .next;
        // Same Blocked(Permission) stays settled
        let same_b = apply_event(
            &st_b,
            ThreadEvent::RuntimeTick(RuntimeTickInput {
                live_activity: Some(ActivityState::Blocked {
                    kind: BlockedKind::Permission,
                    progress: None,
                    msg: None,
                }),
                ..Default::default()
            }),
            &ctx(600),
        )
        .unwrap()
        .next;
        assert!(matches!(same_b.shelf, ShelfState::Settled { .. }));

        // Blocked(Permission) -> Working MUST unsettle!
        let to_w = apply_event(
            &same_b,
            ThreadEvent::RuntimeTick(RuntimeTickInput {
                live_activity: Some(ActivityState::Working {
                    since_ms: 700,
                    progress: None,
                    msg: None,
                }),
                ..Default::default()
            }),
            &ctx(700),
        )
        .unwrap()
        .next;
        assert!(matches!(to_w.shelf, ShelfState::Active { .. }));
    }

    #[test]
    fn resume_uses_fallback_cwd_before_home_and_unarchives_archived_threads() {
        let mut st = ThreadState::new_default("tb-res", 100);
        st = apply_event(
            &st,
            ThreadEvent::Unload {
                snapshot: ThreadSnapshot {
                    tab_id: "tb-res".into(),
                    agent: "shell".into(),
                    cwd: String::new(),
                    ..Default::default()
                },
                force: true,
                live_activity: None,
                has_live_children: false,
            },
            &ctx(150),
        )
        .unwrap()
        .next;
        let arch_dormant = apply_event(
            &st,
            ThreadEvent::Archive {
                archived: true,
                live_activity: None,
                has_live_children: false,
            },
            &ctx(200),
        )
        .unwrap();
        assert!(arch_dormant.effects.is_empty());
        st = arch_dormant.next;
        let out = apply_event(
            &st,
            ThreadEvent::Resume {
                fallback_snapshot: Some(ThreadSnapshot {
                    tab_id: "tb-res".into(),
                    agent: "codex".into(),
                    cwd: "/repo/beta".into(),
                    session_id: "sid-fb".into(),
                    ..Default::default()
                }),
                home_cwd: "/Users/test".into(),
                extra_panes: vec![],
            },
            &ctx(300),
        )
        .unwrap();
        assert!(matches!(
            out.next.shelf,
            ShelfState::Active {
                woke_from_snooze: false
            }
        ));
        assert_eq!(out.next.dormant, DormantState::Live);
        let snap = out.next.snapshot.unwrap();
        assert_eq!(snap.cwd, "/repo/beta");
        assert_eq!(snap.agent, "codex");
        assert_eq!(snap.session_id, "sid-fb");
    }

    #[test]
    fn mark_seen_preserves_timestamps_and_noops_when_clean() {
        let mut st = ThreadState::new_default("tb-seen", 100);
        st.unread = true;
        st.last_turn = 3;
        st.updated_at = 500;
        st.last_activity_at = 400;

        let out1 = apply_event(&st, ThreadEvent::MarkSeen { seen_turn: 3 }, &ctx(900)).unwrap();
        assert!(out1.changed);
        assert_eq!(out1.next.updated_at, 500);
        assert_eq!(out1.next.last_activity_at, 400);

        let out2 = apply_event(
            &out1.next,
            ThreadEvent::MarkSeen { seen_turn: 3 },
            &ctx(1200),
        )
        .unwrap();
        assert!(!out2.changed);
    }

    #[test]
    fn external_live_term_preserves_snapshot_and_clears_dormant() {
        let mut st = ThreadState::new_default("tb-ext", 100);
        st = apply_event(
            &st,
            ThreadEvent::Unload {
                snapshot: ThreadSnapshot {
                    tab_id: "tb-ext".into(),
                    agent: "claude".into(),
                    session_id: "s-123".into(),
                    cwd: "/repo/a".into(),
                    ..Default::default()
                },
                force: true,
                live_activity: None,
                has_live_children: false,
            },
            &ctx(200),
        )
        .unwrap()
        .next;
        assert!(st.dormant.is_unloaded());
        let out = apply_event(
            &st,
            ThreadEvent::RuntimeTick(RuntimeTickInput {
                has_live_term: true,
                ..Default::default()
            }),
            &ctx(300),
        )
        .unwrap();
        assert_eq!(out.next.dormant, DormantState::Live);
        assert_eq!(out.next.snapshot.unwrap().session_id, "s-123");
    }

    #[test]
    fn settled_working_ignores_wall_clock_ticks_and_unsettles_on_new_turn_or_restart() {
        let mut st = ThreadState::new_default("tb-sw", 100);
        st.last_turn = 1;
        st.seen_turn = 1;
        st.activity = ActivityState::Working {
            since_ms: 100,
            progress: Some(10),
            msg: Some("building".into()),
        };
        st = apply_event(
            &st,
            ThreadEvent::Settle {
                settled: true,
                reason: Some("manual".into()),
                live_activity: None,
                live_turn: None,
                children_active: false,
            },
            &ctx(200),
        )
        .unwrap()
        .next;

        // Subsequent ticks where caller passes `since_ms: now` (> settled_at) with same turn/progress/msg
        // must keep Settled AND produce changed == false (no DB write churn).
        let tick_same = apply_event(
            &st,
            ThreadEvent::RuntimeTick(RuntimeTickInput {
                live_activity: Some(ActivityState::Working {
                    since_ms: 350,
                    progress: Some(10),
                    msg: Some("building".into()),
                }),
                max_turn: 1,
                ..Default::default()
            }),
            &ctx(350),
        )
        .unwrap();
        assert!(!tick_same.changed);
        assert!(matches!(tick_same.next.shelf, ShelfState::Settled { .. }));
        assert_eq!(
            tick_same.next.activity,
            ActivityState::Working {
                since_ms: 100,
                progress: Some(10),
                msg: Some("building".into()),
            }
        );

        // If a new turn starts while settled+working, it MUST unsettle.
        let tick_new_turn = apply_event(
            &st,
            ThreadEvent::RuntimeTick(RuntimeTickInput {
                live_activity: Some(ActivityState::Working {
                    since_ms: 400,
                    progress: None,
                    msg: None,
                }),
                max_turn: 2,
                ..Default::default()
            }),
            &ctx(400),
        )
        .unwrap();
        assert!(tick_new_turn.changed);
        assert!(matches!(
            tick_new_turn.next.shelf,
            ShelfState::Active {
                woke_from_snooze: false
            }
        ));

        // Or if it transitions Working -> Idle (after hysteresis) -> Working again, it MUST unsettle.
        let after_idle = apply_event(
            &st,
            ThreadEvent::RuntimeTick(RuntimeTickInput {
                live_activity: Some(ActivityState::Done),
                max_turn: 1,
                ..Default::default()
            }),
            &ctx(300),
        )
        .unwrap()
        .next;
        let settled_idle = apply_event(
            &after_idle,
            ThreadEvent::RuntimeTick(RuntimeTickInput {
                live_activity: Some(ActivityState::Done),
                max_turn: 1,
                ..Default::default()
            }),
            &ctx(2500),
        )
        .unwrap()
        .next;
        assert!(matches!(
            settled_idle.shelf,
            ShelfState::Settled {
                while_active: None,
                ..
            }
        ));
        let restarted = apply_event(
            &settled_idle,
            ThreadEvent::RuntimeTick(RuntimeTickInput {
                live_activity: Some(ActivityState::Working {
                    since_ms: 3000,
                    progress: None,
                    msg: None,
                }),
                max_turn: 1,
                ..Default::default()
            }),
            &ctx(3000),
        )
        .unwrap();
        assert!(restarted.changed);
        assert!(matches!(
            restarted.next.shelf,
            ShelfState::Active {
                woke_from_snooze: false
            }
        ));
    }

    #[test]
    fn runtime_tick_turn_started_and_working_dismiss_woke_alert_safely() {
        let mut woke = ThreadState::new_default("tb-woke", 100);
        woke.activity = ActivityState::Done;
        woke.shelf = ShelfState::Active {
            woke_from_snooze: true,
        };
        let tick_at =
            |st: &ThreadState, act: ActivityState, max_turn: i64, turn_started: bool, now: i64| {
                apply_event(
                    st,
                    ThreadEvent::RuntimeTick(RuntimeTickInput {
                        live_activity: Some(act),
                        max_turn,
                        turn_started,
                        ..Default::default()
                    }),
                    &ctx(now),
                )
                .unwrap()
            };

        // Idle/Done tick without turn_started keeps woke_from_snooze=true and turn_starts=0.
        let quiet = tick_at(&woke, ActivityState::Done, 0, false, 300);
        assert!(!quiet.changed);
        assert_eq!(quiet.next.turn_starts, 0);
        assert!(matches!(
            quiet.next.shelf,
            ShelfState::Active {
                woke_from_snooze: true
            }
        ));

        // turn_started=true increments turn_starts and clears woke_from_snooze directly on server.
        let started = tick_at(&woke, ActivityState::Done, 1, true, 400);
        assert!(started.changed);
        assert_eq!(started.next.turn_starts, 1);
        assert!(matches!(
            started.next.shelf,
            ShelfState::Active {
                woke_from_snooze: false
            }
        ));
        assert_eq!(
            tick_at(&started.next, ActivityState::Done, 2, true, 500)
                .next
                .turn_starts,
            2
        );
        // The counter survives the record round trip the store and wire use.
        assert_eq!(
            ThreadState::from_record(&started.next.to_record()).turn_starts,
            1
        );

        // Stuck working + woke_from_snooze=true (e.g. legacy row after daemon restart) heals when
        // Working is observed outside the resume-restore grace window.
        let mut stuck = ThreadState::new_default("tb-stuck", 100);
        stuck.last_turn = 3;
        stuck.shelf = ShelfState::Active {
            woke_from_snooze: true,
        };
        let healed = tick_at(
            &stuck,
            ActivityState::Working {
                since_ms: 200,
                progress: None,
                msg: None,
            },
            3,
            false,
            500,
        );
        assert!(healed.changed);
        assert!(matches!(
            healed.next.shelf,
            ShelfState::Active {
                woke_from_snooze: false
            }
        ));

        // SnoozeExpired + CompoundResume(preserve_woke: true) preserves woke_from_snooze during
        // the initial session-restore Working pulse (turn 0 within grace), then clears it once
        // the grace expires or turn_started fires.
        let mut dormant_snz = ThreadState::new_default("tb-snz-res", 100);
        dormant_snz.dormant = DormantState::Dormant { unloaded_at: 200 };
        dormant_snz.shelf = ShelfState::Snoozed {
            snoozed_at: 200,
            until_ms: 900,
            while_active: None,
        };
        dormant_snz.snapshot = Some(ThreadSnapshot {
            tab_id: "tb-snz-res".into(),
            agent: "codex".into(),
            cwd: "/repo/app".into(),
            ..Default::default()
        });
        let expired = apply_event(&dormant_snz, ThreadEvent::SnoozeExpired, &ctx(1_000))
            .unwrap()
            .next;
        let auto_resumed = apply_event(
            &expired,
            ThreadEvent::CompoundResume {
                unsettle: false,
                unarchive: false,
                wake: false,
                pin: false,
                preserve_woke: true,
                space_id: None,
                fallback_snapshot: None,
                home_cwd: "/home/qa".into(),
                extra_panes: vec![],
            },
            &ctx(1_000),
        )
        .unwrap()
        .next;
        assert!(matches!(
            auto_resumed.shelf,
            ShelfState::Active {
                woke_from_snooze: true
            }
        ));
        let restoring = tick_at(
            &auto_resumed,
            ActivityState::Working {
                since_ms: 1_100,
                progress: None,
                msg: None,
            },
            0,
            false,
            1_500,
        );
        assert!(matches!(
            restoring.next.shelf,
            ShelfState::Active {
                woke_from_snooze: true
            }
        ));
        let past_grace = tick_at(
            &restoring.next,
            ActivityState::Working {
                since_ms: 1_100,
                progress: None,
                msg: None,
            },
            0,
            false,
            1_000 + RESUME_RESTORE_WOKE_GRACE_MS + 1,
        );
        assert!(matches!(
            past_grace.next.shelf,
            ShelfState::Active {
                woke_from_snooze: false
            }
        ));

        // Manual CompoundResume(preserve_woke: false) and Settle{settled: false} clear woke_from_snooze.
        let manual_res = apply_event(
            &woke,
            ThreadEvent::CompoundResume {
                unsettle: false,
                unarchive: false,
                wake: false,
                pin: false,
                preserve_woke: false,
                space_id: None,
                fallback_snapshot: None,
                home_cwd: "/home/qa".into(),
                extra_panes: vec![],
            },
            &ctx(3_000),
        )
        .unwrap();
        assert!(matches!(
            manual_res.next.shelf,
            ShelfState::Active {
                woke_from_snooze: false
            }
        ));
        let manual_unsettle = apply_event(
            &woke,
            ThreadEvent::Settle {
                settled: false,
                reason: None,
                live_activity: None,
                live_turn: None,
                children_active: false,
            },
            &ctx(3_000),
        )
        .unwrap();
        assert!(matches!(
            manual_unsettle.next.shelf,
            ShelfState::Active {
                woke_from_snooze: false
            }
        ));
    }

    #[test]
    fn compound_resume_bumps_activity_resets_hysteresis_and_validates_flags() {
        assert!(validate_compound_resume_flags(Some(true), None, false, None, Some(true)).is_ok());
        assert!(matches!(
            validate_compound_resume_flags(Some(false), None, false, None, Some(true)),
            Err(DomainError::InvalidInput(_))
        ));
        assert!(matches!(
            validate_compound_resume_flags(None, Some(true), false, None, Some(true)),
            Err(DomainError::InvalidInput(_))
        ));
        assert!(matches!(
            validate_compound_resume_flags(None, None, true, None, Some(true)),
            Err(DomainError::InvalidInput(_))
        ));
        assert!(matches!(
            validate_compound_resume_flags(None, None, false, Some(true), Some(true)),
            Err(DomainError::InvalidInput(_))
        ));

        let mut st = ThreadState::new_default("tb-cr", 100);
        st.last_turn = 4;
        st.seen_turn = 1;
        st.unread = true;
        st.last_activity_at = 50;
        st.working_left_at = Some(200);
        st.activity = ActivityState::Working {
            since_ms: 100,
            progress: Some(50),
            msg: Some("old".into()),
        };
        st.shelf = ShelfState::Settled {
            settled_at: 250,
            reason: "manual".into(),
            while_active: None,
        };
        st.dormant = DormantState::Dormant { unloaded_at: 300 };

        let out = apply_event(
            &st,
            ThreadEvent::CompoundResume {
                unsettle: true,
                unarchive: false,
                wake: false,
                pin: false,
                preserve_woke: false,
                space_id: Some("sp-new".into()),
                fallback_snapshot: Some(ThreadSnapshot {
                    tab_id: "tb-cr".into(),
                    agent: "codex".into(),
                    cwd: "/repo/cr".into(),
                    ..Default::default()
                }),
                home_cwd: "/home/qa".into(),
                extra_panes: vec![],
            },
            &ctx(9_999),
        )
        .unwrap();

        assert_eq!(out.next.space_id, "sp-new");
        assert_eq!(out.next.dormant, DormantState::Live);
        assert!(matches!(
            out.next.shelf,
            ShelfState::Active {
                woke_from_snooze: false
            }
        ));
        assert_eq!(out.next.last_activity_at, 9_999);
        assert_eq!(out.next.updated_at, 9_999);
        assert_eq!(out.next.working_left_at, None);
        assert_eq!(out.next.activity, ActivityState::Idle);
        assert!(!out.next.unread);
        assert_eq!(out.next.seen_turn, 4);
    }

    #[test]
    fn shell_runtime_tick_clears_last_known_agent_and_live_claim_when_live() {
        let mut st = ThreadState::new_default("tb-sh", 100);
        st.last_known_agent = Some("codex".into());
        st.live_agent = Some("codex".into());
        st.live_session_id = Some("sid-1".into());
        st.live_session_file = Some("/tmp/s.jsonl".into());
        st.agent_started_at_ms = Some(120);
        st.dormant = DormantState::Dormant { unloaded_at: 200 };

        // While dormant without resume, "shell" runtime tick does NOT wipe dormant metadata.
        let still_dormant = apply_event(
            &st,
            ThreadEvent::RuntimeTick(RuntimeTickInput {
                has_live_term: false,
                has_dormant_pane: true,
                has_keep_dormant: true,
                all_panes_detached: true,
                last_known_agent: Some("shell".into()),
                ..Default::default()
            }),
            &ctx(300),
        )
        .unwrap();
        assert_eq!(
            still_dormant.next.last_known_agent.as_deref(),
            Some("codex")
        );

        // On live tick (even transitioning Dormant -> Live), "shell" clears agent + claim immediately.
        let now_live = apply_event(
            &still_dormant.next,
            ThreadEvent::RuntimeTick(RuntimeTickInput {
                has_live_term: true,
                last_known_agent: Some("shell".into()),
                ..Default::default()
            }),
            &ctx(400),
        )
        .unwrap();
        assert_eq!(now_live.next.dormant, DormantState::Live);
        assert_eq!(now_live.next.last_known_agent, None);
        assert_eq!(now_live.next.live_agent, None);
        assert_eq!(now_live.next.live_session_id, None);
        assert_eq!(now_live.next.live_session_file, None);
        assert_eq!(now_live.next.agent_started_at_ms, None);
    }

    #[test]
    fn compound_resume_seeds_live_claim_until_agent_exits_to_shell() {
        let mut st = ThreadState::new_default("tb-res-sid", 100);
        st.dormant = DormantState::Dormant { unloaded_at: 200 };
        st.snapshot = Some(ThreadSnapshot {
            tab_id: "tb-res-sid".into(),
            agent: "codex".into(),
            session_id: "sid-original-123".into(),
            session_file: "/tmp/codex-sid.jsonl".into(),
            cwd: "/repo/app".into(),
            ..Default::default()
        });

        let resumed = apply_event(
            &st,
            ThreadEvent::CompoundResume {
                unsettle: true,
                unarchive: false,
                wake: false,
                pin: false,
                preserve_woke: false,
                space_id: Some("sp1".into()),
                fallback_snapshot: None,
                home_cwd: "/home/qa".into(),
                extra_panes: vec![],
            },
            &ctx(300),
        )
        .unwrap()
        .next;
        assert_eq!(resumed.live_agent.as_deref(), Some("codex"));
        assert_eq!(resumed.live_session_id.as_deref(), Some("sid-original-123"));
        assert_eq!(
            resumed.live_session_file.as_deref(),
            Some("/tmp/codex-sid.jsonl")
        );

        // Transient wrapper tick (best_agent = None, clear_live_claim = false) preserves claim.
        let transient = apply_event(
            &resumed,
            ThreadEvent::RuntimeTick(RuntimeTickInput {
                has_live_term: true,
                last_known_agent: None,
                clear_live_claim: false,
                ..Default::default()
            }),
            &ctx(400),
        )
        .unwrap()
        .next;
        assert_eq!(transient.live_agent.as_deref(), Some("codex"));
        assert_eq!(
            transient.live_session_id.as_deref(),
            Some("sid-original-123")
        );

        // Exiting back to interactive shell clears last_known_agent and live claim (Bug #1).
        let exited = apply_event(
            &transient,
            ThreadEvent::RuntimeTick(RuntimeTickInput {
                has_live_term: true,
                last_known_agent: Some("shell".into()),
                ..Default::default()
            }),
            &ctx(500),
        )
        .unwrap()
        .next;
        assert_eq!(exited.last_known_agent, None);
        assert_eq!(exited.live_agent, None);
        assert_eq!(exited.live_session_id, None);
        assert_eq!(exited.live_session_file, None);
    }

    #[test]
    fn child_working_anchor_and_busy_guards() {
        let mut st = ThreadState::new_default("tb-parent", 100);
        // Settling idle parent with active child records ChildWorking anchor.
        st = apply_event(
            &st,
            ThreadEvent::Settle {
                settled: true,
                reason: Some("manual".into()),
                live_activity: None,
                live_turn: None,
                children_active: true,
            },
            &ctx(200),
        )
        .unwrap()
        .next;
        assert!(matches!(
            st.shelf,
            ShelfState::Settled {
                while_active: Some(SettledActiveAnchor::ChildWorking),
                ..
            }
        ));

        // Same working child without new child / attention / failure stays Settled.
        let tick_same = apply_event(
            &st,
            ThreadEvent::RuntimeTick(RuntimeTickInput {
                live_activity: Some(ActivityState::Idle),
                has_active_children: true,
                ..Default::default()
            }),
            &ctx(300),
        )
        .unwrap();
        assert!(matches!(tick_same.next.shelf, ShelfState::Settled { .. }));

        // Child requesting attention unsettles parent cleanly.
        let tick_attn = apply_event(
            &tick_same.next,
            ThreadEvent::RuntimeTick(RuntimeTickInput {
                live_activity: Some(ActivityState::Idle),
                has_active_children: true,
                has_attention_children: true,
                ..Default::default()
            }),
            &ctx(400),
        )
        .unwrap();
        assert!(matches!(tick_attn.next.shelf, ShelfState::Active { .. }));

        // Archive and unload, even when forced, refuse while live children exist.
        let arch_err = apply_event(
            &tick_attn.next,
            ThreadEvent::Archive {
                archived: true,
                live_activity: None,
                has_live_children: true,
            },
            &ctx(500),
        );
        assert_eq!(arch_err.unwrap_err(), DomainError::ThreadBusy);

        let unload_noop = apply_event(
            &tick_attn.next,
            ThreadEvent::Unload {
                snapshot: ThreadSnapshot::default(),
                force: true,
                live_activity: None,
                has_live_children: true,
            },
            &ctx(500),
        )
        .unwrap();
        assert!(!unload_noop.changed);
        assert!(!unload_noop.next.dormant.is_unloaded());

        // Settling when both parent AND child are working (anchor=Working, Leave running)
        // must transition Working -> ChildWorking when parent finishes while child keeps running,
        // rather than auto-unsettling; and once children finish (while_active=None), a later
        // working child unsettles to Active.
        let mut both_working = ThreadState::new_default("tb-both", 100);
        let work_act = ActivityState::Working {
            since_ms: 100,
            msg: None,
            progress: None,
        };
        both_working.activity = work_act.clone();
        let settled_both = apply_event(
            &both_working,
            ThreadEvent::Settle {
                settled: true,
                reason: Some("manual".into()),
                live_activity: Some(work_act),
                live_turn: None,
                children_active: true,
            },
            &ctx(600),
        )
        .unwrap()
        .next;
        assert!(matches!(
            settled_both.shelf,
            ShelfState::Settled {
                while_active: Some(SettledActiveAnchor::Working),
                ..
            }
        ));

        let parent_done_child_still_running = apply_event(
            &settled_both,
            ThreadEvent::RuntimeTick(RuntimeTickInput {
                live_activity: Some(ActivityState::Idle),
                has_active_children: true,
                ..Default::default()
            }),
            &ctx(700),
        )
        .unwrap()
        .next;
        assert!(matches!(
            parent_done_child_still_running.shelf,
            ShelfState::Settled {
                while_active: Some(SettledActiveAnchor::ChildWorking),
                ..
            }
        ));

        let child_finished = apply_event(
            &parent_done_child_still_running,
            ThreadEvent::RuntimeTick(RuntimeTickInput {
                live_activity: Some(ActivityState::Idle),
                has_active_children: false,
                ..Default::default()
            }),
            &ctx(800),
        )
        .unwrap()
        .next;
        assert!(matches!(
            child_finished.shelf,
            ShelfState::Settled {
                while_active: None,
                ..
            }
        ));

        let later_new_child = apply_event(
            &child_finished,
            ThreadEvent::RuntimeTick(RuntimeTickInput {
                live_activity: Some(ActivityState::Idle),
                has_active_children: true,
                ..Default::default()
            }),
            &ctx(900),
        )
        .unwrap()
        .next;
        assert!(matches!(later_new_child.shelf, ShelfState::Active { .. }));
    }

    #[test]
    fn snooze_never_policy_holds_across_blocked_working_failed_and_child_signals() {
        let mut st = ThreadState::new_default("tb-snz-never", 100);
        st.activity = ActivityState::Blocked {
            kind: BlockedKind::Question,
            progress: None,
            msg: Some("Which branch?".into()),
        };

        // Snoozing while awaiting_input captures anchor and stays Snoozed under Never policy.
        st = apply_event(
            &st,
            ThreadEvent::Snooze {
                until_ms: 10_000,
                auto_unload_if_idle: false,
                live_activity: Some(st.activity.clone()),
                live_turn: Some(2),
                children_active: false,
            },
            &ctx(200),
        )
        .unwrap()
        .next;
        assert!(matches!(
            st.shelf,
            ShelfState::Snoozed {
                while_active: Some(SettledActiveAnchor::Blocked(BlockedKind::Question)),
                ..
            }
        ));

        // Same question, working, failed, and child escalations must NEVER wake under Never policy.
        for act in [
            ActivityState::Blocked {
                kind: BlockedKind::Question,
                progress: None,
                msg: Some("Which branch?".into()),
            },
            ActivityState::Working {
                since_ms: 300,
                progress: None,
                msg: None,
            },
            ActivityState::Blocked {
                kind: BlockedKind::Permission,
                progress: None,
                msg: None,
            },
            ActivityState::Failed {
                exit_code: Some(1),
                msg: Some("boom".into()),
            },
        ] {
            let out = apply_event(
                &st,
                ThreadEvent::RuntimeTick(RuntimeTickInput {
                    live_activity: Some(act),
                    has_active_children: true,
                    has_attention_children: true,
                    child_failed: true,
                    max_turn: 3,
                    ..Default::default()
                }),
                &ctx(500),
            )
            .unwrap();
            assert!(
                matches!(out.next.shelf, ShelfState::Snoozed { .. }),
                "Never policy must keep thread snoozed across activity & child transitions"
            );
            st = out.next;
        }

        // Only SnoozeExpired wakes it once until_ms is reached.
        let expired = apply_event(&st, ThreadEvent::SnoozeExpired, &ctx(10_000)).unwrap();
        assert!(matches!(
            expired.next.shelf,
            ShelfState::Active {
                woke_from_snooze: true
            }
        ));
    }

    #[test]
    fn snooze_on_escalation_holds_preexisting_state_and_wakes_on_new_escalation() {
        let mut st = ThreadState::new_default("tb-snz-esc", 100);
        let q = ActivityState::Blocked {
            kind: BlockedKind::Question,
            progress: None,
            msg: Some("Need input".into()),
        };
        st.activity = q.clone();

        st = apply_event(
            &st,
            ThreadEvent::Snooze {
                until_ms: 20_000,
                auto_unload_if_idle: false,
                live_activity: Some(q.clone()),
                live_turn: Some(1),
                children_active: false,
            },
            &ctx_on_escalation(200),
        )
        .unwrap()
        .next;

        // Continuing pre-existing Blocked(Question) keeps Snoozed (no 18ms bounce).
        let still_same = apply_event(
            &st,
            ThreadEvent::RuntimeTick(RuntimeTickInput {
                live_activity: Some(q),
                max_turn: 1,
                ..Default::default()
            }),
            &ctx_on_escalation(300),
        )
        .unwrap();
        assert!(matches!(still_same.next.shelf, ShelfState::Snoozed { .. }));

        // Moving to Working clears the old Blocked anchor without waking early.
        let resumed_work = apply_event(
            &still_same.next,
            ThreadEvent::RuntimeTick(RuntimeTickInput {
                live_activity: Some(ActivityState::Working {
                    since_ms: 400,
                    progress: None,
                    msg: None,
                }),
                max_turn: 2,
                ..Default::default()
            }),
            &ctx_on_escalation(400),
        )
        .unwrap()
        .next;
        assert!(matches!(
            resumed_work.shelf,
            ShelfState::Snoozed {
                while_active: Some(SettledActiveAnchor::Working),
                ..
            }
        ));

        // A genuinely NEW escalation (Working -> Blocked(Permission)) wakes early.
        let new_esc = apply_event(
            &resumed_work,
            ThreadEvent::RuntimeTick(RuntimeTickInput {
                live_activity: Some(ActivityState::Blocked {
                    kind: BlockedKind::Permission,
                    progress: None,
                    msg: None,
                }),
                max_turn: 2,
                ..Default::default()
            }),
            &ctx_on_escalation(500),
        )
        .unwrap();
        assert!(matches!(
            new_esc.next.shelf,
            ShelfState::Active {
                woke_from_snooze: true
            }
        ));

        // Snoozing an already Failed thread preserves Failed anchor and stays Snoozed until cleared.
        let mut failed = ThreadState::new_default("tb-snz-fail", 100);
        let fail_act = ActivityState::Failed {
            exit_code: Some(1),
            msg: Some("err".into()),
        };
        failed = apply_event(
            &failed,
            ThreadEvent::Snooze {
                until_ms: 20_000,
                auto_unload_if_idle: false,
                live_activity: Some(fail_act.clone()),
                live_turn: None,
                children_active: false,
            },
            &ctx_on_escalation(200),
        )
        .unwrap()
        .next;
        let same_fail = apply_event(
            &failed,
            ThreadEvent::RuntimeTick(RuntimeTickInput {
                live_activity: Some(fail_act),
                ..Default::default()
            }),
            &ctx_on_escalation(300),
        )
        .unwrap();
        assert!(matches!(same_fail.next.shelf, ShelfState::Snoozed { .. }));

        // Pre-existing Failed anchor survives record serialization round-trip.
        let round_trip = ThreadState::from_record(&same_fail.next.to_record());
        assert!(matches!(
            round_trip.shelf,
            ShelfState::Snoozed {
                while_active: Some(SettledActiveAnchor::Failed),
                ..
            }
        ));
    }

    #[test]
    fn archive_and_cleanup_archive_clear_working_left_at() {
        let mut st = ThreadState::new_default("tb-arch-left", 100);
        st.activity = ActivityState::Working {
            since_ms: 100,
            progress: None,
            msg: None,
        };
        st.working_left_at = Some(150);

        let arch = apply_event(
            &st,
            ThreadEvent::Archive {
                archived: true,
                live_activity: Some(ActivityState::Done),
                has_live_children: false,
            },
            &ctx(200),
        )
        .unwrap();
        assert_eq!(arch.next.working_left_at, None);

        let mut settled = ThreadState::new_default("tb-ca-left", 100);
        settled.activity = ActivityState::Working {
            since_ms: 100,
            progress: None,
            msg: None,
        };
        settled.working_left_at = Some(150);
        settled.shelf = ShelfState::Settled {
            settled_at: 160,
            reason: "manual".into(),
            while_active: None,
        };
        let ca = apply_event(&settled, ThreadEvent::CleanupArchive, &ctx(500)).unwrap();
        assert_eq!(ca.next.working_left_at, None);
    }

    #[test]
    fn snoozed_hysteresis_expiry_clears_or_demotes_working_anchor() {
        let mut st = ThreadState::new_default("tb-snz-hyst", 100);
        st.activity = ActivityState::Working {
            since_ms: 100,
            progress: None,
            msg: None,
        };
        st = apply_event(
            &st,
            ThreadEvent::Snooze {
                until_ms: 20_000,
                auto_unload_if_idle: false,
                live_activity: Some(st.activity.clone()),
                live_turn: Some(1),
                children_active: false,
            },
            &ctx_on_escalation(200),
        )
        .unwrap()
        .next;
        st = apply_event(
            &st,
            ThreadEvent::RuntimeTick(RuntimeTickInput {
                live_activity: Some(ActivityState::Done),
                max_turn: 1,
                ..Default::default()
            }),
            &ctx_on_escalation(300),
        )
        .unwrap()
        .next;
        // Hysteresis expiry with no active children clears while_active -> None.
        let cleared = apply_event(
            &st,
            ThreadEvent::RuntimeTick(RuntimeTickInput {
                live_activity: Some(ActivityState::Done),
                max_turn: 1,
                ..Default::default()
            }),
            &ctx_on_escalation(2_400),
        )
        .unwrap()
        .next;
        assert!(matches!(
            cleared.shelf,
            ShelfState::Snoozed {
                while_active: None,
                ..
            }
        ));

        // Hysteresis expiry while children remain active demotes Working -> ChildWorking.
        let with_child = apply_event(
            &st,
            ThreadEvent::RuntimeTick(RuntimeTickInput {
                live_activity: Some(ActivityState::Done),
                has_active_children: true,
                max_turn: 1,
                ..Default::default()
            }),
            &ctx_on_escalation(2_400),
        )
        .unwrap()
        .next;
        assert!(matches!(
            with_child.shelf,
            ShelfState::Snoozed {
                while_active: Some(SettledActiveAnchor::ChildWorking),
                ..
            }
        ));
    }
}
