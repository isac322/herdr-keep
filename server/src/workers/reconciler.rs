use crate::config::home_dir;
use crate::coordinator::{AppliedSession, SessionCoordinator};
use crate::core_client::{
    CoreClient, CorePane, CoreScopedRpcError, CoreSnapshot, CoreSpace, CoreTab, CoreTerminal,
    TerminalRunOpts, is_shell_program, terminal_program_is_shell,
};
use crate::domain::DomainError;
use crate::domain::path::{canonical_folder_key, expand_tilde_nonempty};
pub use crate::domain::path::{
    is_home_folder, is_managed_worktree_folder, is_scratch_folder, normalize_folder,
};
pub use crate::domain::project::{
    ProjectUpsertSpec, apply_project_upsert, canonical_project_identity,
};
use crate::domain::session::{
    ActivityKind, ActivityState, BlockedKind, DORMANT_PREVIEW_LINE_CAP, LiveTranscriptClaim,
    RuntimeTickInput, SessionAggregate, SessionEffect, SessionEvent, apply_event,
    merge_resume_snapshot, pick_lead_pane_index, sanitize_preview_lines,
    validate_compound_resume_flags,
};
#[cfg(test)]
use crate::domain::terminal_tree::LiveTerminalForest;
use crate::domain::terminal_tree::{
    ChildTickSignals, descendant_terminals_in_snapshot, has_live_descendants_in_snapshot,
};
use crate::protocol::EventBus;
use crate::protocol::domain::{
    DomainEvent, PaneLayoutNode, SecondaryPaneSnapshot, SessionSnapshot, SessionView,
};
use crate::store::{
    ADOPTED_TAB_PREFIX, DeferredOrphanCleanup, DocRevision, LayoutSurvey, MutationPolicy, Store,
    StoreError, StoreMutationError, now_ms,
};
use crate::tab_locks::TabLockGuard;
#[cfg(test)]
use crate::tab_locks::TabLockRegistry;
use crate::workers::commands::{any_runs_command_now, runs_command};
use crate::workers::fs_api::detect_project_favicon;
use crate::workers::git_cmd::{GitError, run_git_async};
use crate::workers::git_pr::GitPrWorker;
use crate::workers::scheduler::{
    ClosedWorktreeCandidate, DeadlineEvalCtx, resolve_session_workspace_root,
};
use crate::workers::sessions::{
    AgyConversationResolution, SessionDiscoveryFilter, can_scan_fallback_sessions, canonical_path,
    clean_display_path, clean_harness_title, detect_agent_from_argv, detect_agent_kind,
    discover_session_filtered, extract_first_message_title, is_auto_placeholder_title,
    probe_agy_conversation, read_agy_conversation_meta_filtered, read_session_jsonl_title,
    read_transcript_cwd, resolve_agy_conversation_default,
};
use futures_util::future::join_all;
use rand::Rng;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::Path;
#[cfg(test)]
use std::sync::Arc;
use std::time::Duration;
use tracing::Instrument;

const AUTO_TITLE_SETTLE_DEBOUNCE_MS: i64 = 600;

pub struct ReconcileState {
    pub last_git_sweep_at: i64,
    last_project_alias_scan_at: i64,
    pub tab_enrich_checked_at: HashMap<String, (i64, String)>,
    pub last_probed_raw_sid_by_tab: HashMap<String, String>,
    pub pending_sid_first_seen_by_tab: HashMap<String, (String, i64)>,
    pub agy_meta_cache: HashMap<(String, String, String), (i64, String)>,
    pub session_probe_cache: HashMap<(String, String, String), (i64, String)>,
    pub tombstone_prune_grace_ms: i64,
    pub prior_agent_by_term: HashMap<String, String>,
    pub shell_idle_since_by_term: HashMap<String, i64>,
    /// Terminals that Core started again as a shell, with the conversation they had still stored.
    pub lost_shells: HashMap<String, LostShell>,
    pub turn_obs_by_term: HashMap<String, TermTurnObs>,
    /// When this reconciler started observing terminals. Terminals created later are seeded from
    /// their creation state (turn 0, idle), so a first prompt that completes before the first
    /// sample still counts.
    pub turn_obs_since_ms: i64,
    pub first_missing_at_by_tab: HashMap<String, i64>,
    pub live_claim_checked_at: HashMap<String, (i64, u32)>,
    pub did_startup_reclaim: bool,
    pub last_live_views: BTreeMap<String, SessionView>,
    pub pending_auto_title_by_tab: HashMap<String, (String, i64)>,
}

impl Default for ReconcileState {
    fn default() -> Self {
        Self {
            last_git_sweep_at: 0,
            last_project_alias_scan_at: 0,
            tab_enrich_checked_at: HashMap::new(),
            last_probed_raw_sid_by_tab: HashMap::new(),
            pending_sid_first_seen_by_tab: HashMap::new(),
            agy_meta_cache: HashMap::new(),
            session_probe_cache: HashMap::new(),
            tombstone_prune_grace_ms: 30_000,
            prior_agent_by_term: HashMap::new(),
            shell_idle_since_by_term: HashMap::new(),
            lost_shells: HashMap::new(),
            turn_obs_by_term: HashMap::new(),
            turn_obs_since_ms: crate::store::now_ms(),
            first_missing_at_by_tab: HashMap::new(),
            live_claim_checked_at: HashMap::new(),
            did_startup_reclaim: false,
            last_live_views: BTreeMap::new(),
            pending_auto_title_by_tab: HashMap::new(),
        }
    }
}

pub struct ReconcileOutcome {
    pub shared_ctx: Option<DeadlineEvalCtx>,
    pub evaluated_at_ms: i64,
    pub shell_cleanup_due_at: Option<i64>,
    pub missing_prune_due_at: Option<i64>,
    pub live_claim_due_at: Option<i64>,
    pub title_settle_due_at: Option<i64>,
    pub closed_worktree_candidates: Vec<ClosedWorktreeCandidate>,
}

pub(crate) fn session_views_equal_ignoring_epoch(a: &SessionView, b: &SessionView) -> bool {
    if a.live_epoch == b.live_epoch {
        return a == b;
    }
    let mut b_norm = b.clone();
    b_norm.live_epoch = a.live_epoch;
    a == &b_norm
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
enum TitleProbeKey {
    Agy {
        cwd: String,
        sid: String,
        space_folder: String,
        filter: Option<SessionDiscoveryFilter>,
    },
    JsonlFile {
        ag_kind: String,
        file: String,
        cwd: String,
        space_folder: String,
    },
    DiscoverAndJsonl {
        tab_id: String,
        ag_kind: String,
        cwd: String,
        space_folder: String,
        filter: SessionDiscoveryFilter,
    },
}

struct PendingEnrichTask {
    tab_id: String,
    key: TitleProbeKey,
    ag_kind: String,
    clear_stale_on_empty: bool,
    had_prev_sid: bool,
    prev_sid: String,
    want_title: bool,
    want_live_claim: bool,
    want_agy_sync: bool,
    cur_live_agent_ok: bool,
    cur_live_sid: Option<String>,
    lead_term_addr: Option<String>,
    raw_label_sid: String,
    pending_label_sid: String,
    pending_fast_retry: bool,
    has_stale_agy_sfile: bool,
    expected_lead_labels: BTreeMap<String, Option<String>>,
    agent_started_at_ms: Option<i64>,
}

#[allow(dead_code)]
pub fn normalize_tab_id(tab_id: &str) -> String {
    if let Some((_, right)) = tab_id.split_once('/') {
        right.to_string()
    } else {
        tab_id.to_string()
    }
}

pub fn is_auto_tab_placeholder(name: &str, space_name: &str) -> bool {
    is_auto_placeholder_title(name, space_name)
}

pub fn normalize_pane_status(pane: Option<&CorePane>, term: Option<&CoreTerminal>) -> String {
    let raw = term
        .map(|t| t.status.as_str())
        .filter(|s| !s.is_empty())
        .or_else(|| pane.map(|p| p.status.as_str()))
        .unwrap_or("idle");
    let low = raw.trim().to_lowercase();
    match low.as_str() {
        "working" | "running" | "busy" => "working".into(),
        "pending_approval" | "blocked" | "approval" => {
            let sk = term.map(|t| t.status_kind.trim()).unwrap_or("");
            if sk.eq_ignore_ascii_case("question") {
                "awaiting_input".into()
            } else if sk.eq_ignore_ascii_case("plan") || sk.eq_ignore_ascii_case("plan_ready") {
                "plan_ready".into()
            } else {
                "pending_approval".into()
            }
        }
        "awaiting_input" | "waiting" | "input" => "awaiting_input".into(),
        "failed" | "error" => "failed".into(),
        "plan_ready" | "plan" => "plan_ready".into(),
        "completed" | "done" => "completed".into(),
        _ => "idle".into(),
    }
}

/// Whether a pane of the tab shows a shell or something the user started in one, not an agent.
pub(crate) fn has_shell_pane(snap: &CoreSnapshot, tab_id: &str) -> bool {
    snap.panes
        .iter()
        .filter(|p| p.tab == tab_id)
        .filter_map(|p| Some((p, snap.terminals.get(p.terminal.as_ref()?)?)))
        .any(|(p, t)| {
            t.term_state != "finished"
                && !t.has_live_agent_status
                && matches!(
                    detect_terminal_agent_kind(t, Some(p)).as_str(),
                    "" | "shell"
                )
        })
}

/// See [`runs_command`].
pub(crate) fn pane_runs_command(
    pane: &CorePane,
    terminals: &BTreeMap<String, CoreTerminal>,
) -> bool {
    let t = pane.terminal.as_ref().and_then(|a| terminals.get(a));
    t.is_some_and(runs_command)
}

pub(crate) fn is_pane_busy(pane: &CorePane, terminals: &BTreeMap<String, CoreTerminal>) -> bool {
    let t = pane.terminal.as_ref().and_then(|a| terminals.get(a));
    ActivityKind::from_wire(&normalize_pane_status(Some(pane), t)).is_busy_for_archive()
}

pub fn shell_argv_has_command_flag(argv: &[String]) -> bool {
    let mut i = 1usize;
    while i < argv.len() {
        let low = argv[i].trim().to_ascii_lowercase();
        if low == "--" {
            break;
        }
        if matches!(
            low.as_str(),
            "-c" | "--command" | "-command" | "-encodedcommand" | "-enc"
        ) {
            return true;
        }
        // Bundled POSIX short shell flags such as `-lc`, `-ic`, `-cil`.
        if low.starts_with('-')
            && !low.starts_with("--")
            && low.len() > 2
            && !low.contains('=')
            && low[1..].chars().all(|c| c.is_ascii_alphabetic())
            && low[1..].contains('c')
        {
            return true;
        }
        i += 1;
    }
    false
}

fn is_idle_shell_eligible_for_label_cleanup(term: &CoreTerminal, pane: Option<&CorePane>) -> bool {
    let cur_ag = detect_terminal_agent_kind(term, pane);
    (cur_ag.is_empty() || cur_ag == "shell")
        && term.term_state != "finished"
        && !term.has_live_agent_status
        && terminal_program_is_shell(term)
        && !shell_argv_has_command_flag(&term.fg_argv)
}

pub fn detect_terminal_agent_kind(term: &CoreTerminal, pane: Option<&CorePane>) -> String {
    let pane_is_non_shell_agent = pane.is_some_and(|p| {
        p.program_is_agent == Some(true)
            || (!p.program.is_empty()
                && p.program_is_shell != Some(true)
                && !is_shell_program(&p.program)
                && {
                    let k = detect_agent_kind(&p.program);
                    !k.is_empty() && k != "shell"
                })
    });
    let term_is_shell = terminal_program_is_shell(term);

    // F-11: A live interactive shell with no active agent status never inherits sticky
    // wrapper spawn_argv, stale keep.agent/t3.agent labels, or stale pane.app.
    if !term.has_live_agent_status
        && !pane_is_non_shell_agent
        && term_is_shell
        && !shell_argv_has_command_flag(&term.fg_argv)
    {
        return "shell".to_string();
    }

    let mut saw_shell = term_is_shell || pane.is_some_and(|p| p.program_is_shell == Some(true));
    let fg_argv_agent = detect_agent_from_argv(&term.fg_argv);
    let spawn_argv_agent = detect_agent_from_argv(&term.spawn_argv);
    let cands: [Option<&str>; 9] = [
        Some(term.app.as_str()),
        (!fg_argv_agent.is_empty()).then_some(fg_argv_agent.as_str()),
        (!term.program.is_empty() && !term_is_shell).then_some(term.program.as_str()),
        pane.filter(|p| p.program_is_shell != Some(true))
            .map(|p| p.program.as_str()),
        term.labels.get("keep.agent").map(String::as_str),
        term.labels.get("t3.agent").map(String::as_str),
        Some(term.agent.as_str()),
        pane.map(|p| p.app.as_str()),
        (!spawn_argv_agent.is_empty()).then_some(spawn_argv_agent.as_str()),
    ];
    for raw in cands.into_iter().flatten() {
        let cand = detect_agent_kind(raw);
        if !cand.is_empty() && cand != "shell" {
            return cand;
        }
        if cand == "shell" {
            saw_shell = true;
        }
    }
    if saw_shell {
        "shell".into()
    } else {
        String::new()
    }
}

pub struct TabLiveSummary {
    pub status: String,
    pub activity: ActivityState,
    pub max_turn: i64,
    pub best_agent: Option<String>,
    pub has_working_pane: bool,
    /// Any pane is busy, even when a more severe (failed) pane decides `activity`.
    pub has_busy_pane: bool,
}

pub fn evaluate_tab_live(
    tab_panes: &[&CorePane],
    terms: &BTreeMap<String, CoreTerminal>,
    tab: &CoreTab,
    now: i64,
) -> TabLiveSummary {
    let rank = |s: &str| ActivityKind::from_wire(s).severity();
    let mut best = "idle".to_string();
    let mut best_term: Option<&CoreTerminal> = None;
    let mut max_turn: i64 = 0;
    let mut best_agent: Option<String> = None;
    let mut working_since = tab.working_since;
    let mut has_working_pane = false;
    let mut has_busy_pane = false;

    for p in tab_panes {
        let t = p.terminal.as_ref().and_then(|addr| terms.get(addr));
        let ns = normalize_pane_status(Some(p), t);
        if ns == "working" {
            has_working_pane = true;
        }
        has_busy_pane |= ActivityKind::from_wire(&ns).is_busy_for_archive();
        if rank(&ns) > rank(&best) {
            best = ns;
            best_term = t;
        } else if rank(&ns) == rank(&best) && best_term.is_none() && t.is_some() {
            best_term = t;
        }
        if let Some(term) = t {
            if term.turn > max_turn {
                max_turn = term.turn;
            }
            let cand = detect_terminal_agent_kind(term, Some(p));
            if !cand.is_empty()
                && (best_agent.is_none()
                    || (best_agent.as_deref() == Some("shell") && cand != "shell"))
            {
                best_agent = Some(cand);
            }
            if working_since.is_none() {
                working_since = term.working_since;
            }
        }
    }

    let status_kind = best_term
        .map(|t| t.status_kind.trim())
        .filter(|s| !s.is_empty());
    let status_msg = best_term.and_then(|t| t.status_msg.as_deref());
    let status_progress = best_term.and_then(|t| t.status_progress);
    let mut activity = ActivityState::from_wire(
        &best,
        status_kind,
        status_msg,
        status_progress,
        Some(working_since.unwrap_or(now)),
        now,
    );
    if let ActivityState::Failed {
        ref mut exit_code, ..
    } = activity
    {
        *exit_code = best_term.and_then(|t| t.exit_code);
    } else if let ActivityState::Blocked { ref mut kind, .. } = activity
        && let Some(sk) = status_kind
    {
        *kind = BlockedKind::from_status_kind(Some(sk), &best);
    }

    TabLiveSummary {
        status: best,
        activity,
        max_turn,
        best_agent,
        has_working_pane,
        has_busy_pane,
    }
}

/// Last observed agent turn state of one terminal, used to detect turn starts per terminal.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TermTurnObs {
    turn: i64,
    status: String,
    created_ms: Option<i64>,
    /// The run in progress was already counted (at its working edge, or because it was running
    /// when first seen), so the turn counter bump that herdr-core reports when it completes is
    /// not a second start.
    run_counted: bool,
    /// When the terminal was first found missing from the core snapshot, if it is missing now.
    missing_since: Option<i64>,
}

/// How long a terminal's turn observation outlives its absence from the core snapshot, counted
/// from the first reconcile that finds it missing. A failed `terminal.list` can publish an empty
/// terminal map; when the same terminal comes back, its old observation must still be there or it
/// would be seeded from turn 0 and report its past completions again.
const TURN_OBS_ABSENT_GRACE_MS: i64 = 10 * 60_000;

/// Compares the turn state of every live terminal in a tab with its previous observation and
/// reports whether any of them started a new agent turn, plus the observations to record once
/// the thread update commits (so a failed write retries the same edge on the next tick).
/// Tracking each terminal keeps a prompt in one pane visible even when another pane outranks it
/// in the tab summary.
///
/// herdr-core advances a terminal's turn counter when a turn completes. A run counts once: at
/// its working edge (from a non-busy state, after the terminal has finished at least one turn),
/// or else when its completion advances the counter. A freshly started agent may report working
/// while it restores its session before finishing any turn, so its first prompt counts when that
/// prompt completes. A terminal created after `observing_since_ms` is compared against its
/// creation state (turn 0, idle), so that first prompt counts even if it completes before the
/// first sample. Any other first observation only sets the baseline, and so does a restart at the
/// same address (new creation time or a turn counter that went backwards).
pub fn detect_turn_starts(
    tab_panes: &[&CorePane],
    terms: &BTreeMap<String, CoreTerminal>,
    obs: &HashMap<String, TermTurnObs>,
    observing_since_ms: i64,
) -> (bool, Vec<(String, TermTurnObs)>) {
    let is_busy = |s: &str| matches!(s, "working" | "pending_approval" | "awaiting_input");
    let mut started = false;
    let mut next = Vec::new();
    for p in tab_panes {
        let Some((addr, term)) = p
            .terminal
            .as_deref()
            .and_then(|addr| terms.get(addr).map(|t| (addr, t)))
        else {
            continue;
        };
        if term.term_state == "finished" {
            continue;
        }
        let status = normalize_pane_status(Some(p), Some(term));
        let created_since_observing = term
            .created_ms
            .is_some_and(|created| created >= observing_since_ms);
        let seeded;
        let prev = match obs
            .get(addr)
            .filter(|prev| prev.created_ms == term.created_ms && term.turn >= prev.turn)
        {
            Some(prev) => Some(prev),
            // A terminal created while observing has only ever been at its creation state.
            None if created_since_observing => {
                seeded = TermTurnObs {
                    turn: 0,
                    status: "idle".into(),
                    created_ms: term.created_ms,
                    run_counted: false,
                    missing_since: None,
                };
                Some(&seeded)
            }
            None => None,
        };
        let run_counted = match prev {
            Some(prev) => {
                let finished_a_turn = prev.turn > 0
                    || matches!(prev.status.as_str(), "completed" | "plan_ready" | "failed");
                let edge = status == "working" && finished_a_turn && !is_busy(&prev.status);
                // Completions since the last sample, minus the one that ends an already counted run.
                let completions = term.turn - prev.turn;
                let uncounted = completions - i64::from(prev.run_counted && completions > 0);
                started |= edge || uncounted > 0;
                if completions > 0 {
                    // The counted run ended; only a run that started since then is counted.
                    edge
                } else {
                    // Going idle without a completion (startup restore, interrupt) ends the run.
                    edge || (prev.run_counted && status != "idle")
                }
            }
            // A terminal that predates observation (daemon restart) only sets a baseline. A run
            // already going is treated as counted so its completion is not reported again; at
            // turn 0 nothing has completed yet, so that run is the first prompt and still counts.
            None => is_busy(&status) && term.turn > 0,
        };
        next.push((
            addr.to_string(),
            TermTurnObs {
                turn: term.turn,
                status,
                created_ms: term.created_ms,
                run_counted,
                missing_since: None,
            },
        ));
    }
    (started, next)
}

fn extract_live_pane_title(
    tab_panes: &[&CorePane],
    terminals: &BTreeMap<String, CoreTerminal>,
    sp_folder: &str,
) -> String {
    for p in tab_panes {
        let t = p.terminal.as_ref().and_then(|addr| terminals.get(addr));
        let raw_t = t
            .map(|tm| {
                if !tm.agent_title.is_empty() {
                    tm.agent_title.as_str()
                } else {
                    tm.title.as_str()
                }
            })
            .filter(|s| !s.is_empty())
            .unwrap_or(p.title.as_str());
        let cwd = t
            .map(|tm| tm.cwd.as_str())
            .filter(|c| !c.is_empty())
            .or_else(|| (!p.cwd.is_empty()).then_some(p.cwd.as_str()))
            .unwrap_or(sp_folder);
        let cleaned = clean_harness_title(raw_t, cwd, sp_folder);
        if !cleaned.is_empty() {
            return cleaned;
        }
    }
    String::new()
}

fn extract_live_first_message(
    tab_panes: &[&CorePane],
    terminals: &BTreeMap<String, CoreTerminal>,
    sp_folder: &str,
) -> String {
    for p in tab_panes {
        let Some(t) = p.terminal.as_ref().and_then(|addr| terminals.get(addr)) else {
            continue;
        };
        let cwd = if !t.cwd.is_empty() {
            t.cwd.as_str()
        } else if !p.cwd.is_empty() {
            p.cwd.as_str()
        } else {
            sp_folder
        };
        let cleaned = extract_first_message_title(t.first_message.as_deref(), cwd, sp_folder);
        if !cleaned.is_empty() {
            return cleaned;
        }
    }
    String::new()
}

fn live_claim_retry_ms(attempts: u32) -> i64 {
    match attempts {
        0 => 0,
        1 => 1_500,
        2 => 3_000,
        3 => 5_000,
        4 => 15_000,
        5 => 30_000,
        _ => 60_000,
    }
}

fn insert_claimed_file(set: &mut BTreeSet<String>, raw: &str) {
    let tr = raw.trim();
    if tr.is_empty() {
        return;
    }
    set.insert(tr.to_string());
    let p = Path::new(tr);
    set.insert(clean_display_path(p));
    set.insert(clean_display_path(&canonical_path(p)));
    if let Some(exp) = expand_tilde_nonempty(tr)
        && exp != p
    {
        set.insert(clean_display_path(&exp));
        set.insert(clean_display_path(&canonical_path(&exp)));
    }
}

type SessionClaims = (BTreeSet<String>, BTreeSet<String>);

fn insert_label_claims(entry: &mut SessionClaims, term: &CoreTerminal) {
    for key in [
        "keep.session_id",
        "t3.session_id",
        "keep.pending_session_id",
    ] {
        if let Some(val) = term.labels.get(key) {
            let tr = val.trim();
            if !tr.is_empty() {
                entry.0.insert(tr.to_string());
            }
        }
    }
    for key in ["keep.session_file", "t3.session_file"] {
        if let Some(val) = term.labels.get(key) {
            insert_claimed_file(&mut entry.1, val);
        }
    }
}

/// Conversations in use, by tab. A running terminal that no tab shows, such as a sub-agent, holds
/// its own under its address, so that no tab discovers it.
fn collect_claimed_sessions(
    snap: &CoreSnapshot,
    sessions: &BTreeMap<String, SessionAggregate>,
) -> HashMap<String, (BTreeSet<String>, BTreeSet<String>)> {
    let mut claimed: HashMap<String, (BTreeSet<String>, BTreeSet<String>)> = HashMap::new();
    for (tab_id, sess) in sessions {
        let entry = claimed.entry(tab_id.clone()).or_default();
        if let Some(lsid) = sess.transcript_id() {
            let tr = lsid.trim();
            if !tr.is_empty() {
                entry.0.insert(tr.to_string());
            }
        }
        if let Some(lsfile) = sess.transcript_file() {
            insert_claimed_file(&mut entry.1, lsfile);
        }
        if let Some(th_snap) = sess.snapshot() {
            let sid = th_snap.transcript_id.trim();
            if !sid.is_empty() {
                entry.0.insert(sid.to_string());
            }
            if sess.is_dormant()
                && let Some(psid) = th_snap
                    .pending_transcript_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            {
                entry.0.insert(psid.to_string());
            }
            insert_claimed_file(&mut entry.1, &th_snap.transcript_file);
        }
    }
    let shown: HashSet<&str> = snap
        .panes
        .iter()
        .filter_map(|p| p.terminal.as_deref())
        .collect();
    for term in snap.terminals.values() {
        if term.term_state != "finished" && !shown.contains(term.address.as_str()) {
            insert_label_claims(claimed.entry(term.address.clone()).or_default(), term);
        }
    }
    for p in &snap.panes {
        if let Some(term) = p.terminal.as_ref().and_then(|a| snap.terminals.get(a)) {
            insert_label_claims(claimed.entry(p.tab.clone()).or_default(), term);
        }
        if matches!(
            p.mod_name.as_deref(),
            Some("keep-dormant") | Some("t3-dormant")
        ) && let Some(snap_obj) = p
            .props
            .as_ref()
            .and_then(|pr| pr.get("snapshot"))
            .and_then(|v| v.as_object())
        {
            let entry = claimed.entry(p.tab.clone()).or_default();
            if let Some(sid) = snap_obj
                .get("transcriptId")
                .or_else(|| snap_obj.get("sessionId"))
                .and_then(|v| v.as_str())
            {
                let tr = sid.trim();
                if !tr.is_empty() {
                    entry.0.insert(tr.to_string());
                }
            }
            if let Some(psid) = snap_obj
                .get("pendingTranscriptId")
                .or_else(|| snap_obj.get("pendingSessionId"))
                .or_else(|| snap_obj.get("pending_session_id"))
                .and_then(|v| v.as_str())
            {
                let tr = psid.trim();
                if !tr.is_empty() {
                    entry.0.insert(tr.to_string());
                }
            }
            if let Some(sf) = snap_obj
                .get("transcriptFile")
                .or_else(|| snap_obj.get("sessionFile"))
                .and_then(|v| v.as_str())
            {
                insert_claimed_file(&mut entry.1, sf);
            }
        }
    }
    claimed
}

fn build_discovery_filter_for_tab(
    tab_id: &str,
    min_modified_ms: Option<i64>,
    started_at_ms: Option<i64>,
    foreground_pid: Option<u32>,
    claimed_by_tab: &HashMap<String, (BTreeSet<String>, BTreeSet<String>)>,
) -> SessionDiscoveryFilter {
    let mut exclude_session_ids = BTreeSet::new();
    let mut exclude_session_files = BTreeSet::new();
    for (other_id, (sids, sfiles)) in claimed_by_tab {
        if other_id == tab_id {
            continue;
        }
        exclude_session_ids.extend(sids.iter().cloned());
        exclude_session_files.extend(sfiles.iter().cloned());
    }
    SessionDiscoveryFilter {
        min_modified_ms,
        started_at_ms,
        exclude_session_ids,
        exclude_session_files,
        foreground_pid,
    }
}

fn file_is_excluded(file: &str, filter: &SessionDiscoveryFilter) -> bool {
    let tr = file.trim();
    if tr.is_empty() {
        return false;
    }
    if filter.exclude_session_files.contains(tr) {
        return true;
    }
    let p = Path::new(tr);
    if filter
        .exclude_session_files
        .contains(&clean_display_path(p))
        || filter
            .exclude_session_files
            .contains(&clean_display_path(&canonical_path(p)))
    {
        return true;
    }
    expand_tilde_nonempty(tr).is_some_and(|exp| {
        filter
            .exclude_session_files
            .contains(&clean_display_path(&exp))
            || filter
                .exclude_session_files
                .contains(&clean_display_path(&canonical_path(&exp)))
    })
}

#[derive(Clone, Copy, Debug, Default)]
struct LiveClaimRef<'a> {
    live_agent: Option<&'a str>,
    transcript_id: Option<&'a str>,
    transcript_file: Option<&'a str>,
}

impl<'a> LiveClaimRef<'a> {
    fn from_session(sess: &'a SessionAggregate) -> Self {
        let tr = sess.transcript();
        Self {
            live_agent: tr.agent.as_deref(),
            transcript_id: tr.transcript_id.as_deref(),
            transcript_file: tr.transcript_file.as_deref(),
        }
    }
}

fn resolve_lead_agent_info<'a, 'b>(
    tab_panes: &[&'a CorePane],
    terminals: &'a BTreeMap<String, CoreTerminal>,
    best_agent: Option<&'b str>,
    live_claim: Option<LiveClaimRef<'_>>,
    snapshot: Option<&SessionSnapshot>,
) -> Option<(&'b str, Option<&'a CoreTerminal>, String, String)> {
    let ag_kind = best_agent.filter(|a| !a.is_empty() && *a != "shell")?;
    let lead_term = tab_panes
        .iter()
        .find_map(|p| {
            let t = p.terminal.as_ref().and_then(|a| terminals.get(a))?;
            (detect_terminal_agent_kind(t, Some(p)) == ag_kind).then_some(t)
        })
        .or_else(|| {
            tab_panes
                .iter()
                .find_map(|p| p.terminal.as_ref().and_then(|a| terminals.get(a)))
        });
    let live_matches_agent = live_claim.is_some_and(|c| c.live_agent == Some(ag_kind));
    let sid = lead_term
        .and_then(|t| {
            t.labels
                .get("keep.session_id")
                .or_else(|| t.labels.get("t3.session_id"))
        })
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            if live_matches_agent {
                live_claim
                    .and_then(|c| c.transcript_id)
                    .filter(|s| !s.trim().is_empty())
                    .map(str::to_string)
            } else {
                None
            }
        })
        .or_else(|| {
            snapshot
                .filter(|s| s.agent == ag_kind || s.agent.is_empty())
                .map(|s| s.transcript_id.trim().to_string())
        })
        .unwrap_or_default();
    let sfile = lead_term
        .and_then(|t| {
            t.labels
                .get("keep.session_file")
                .or_else(|| t.labels.get("t3.session_file"))
        })
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| {
            if live_matches_agent {
                live_claim
                    .and_then(|c| c.transcript_file)
                    .filter(|s| !s.trim().is_empty())
                    .map(str::to_string)
            } else {
                None
            }
        })
        .or_else(|| {
            snapshot
                .filter(|s| s.agent == ag_kind || s.agent.is_empty())
                .map(|s| s.transcript_file.trim().to_string())
        })
        .unwrap_or_default();
    Some((ag_kind, lead_term, sid, sfile))
}

const STALE_AGENT_LABELS: [&str; 8] = [
    AGENT_ROOT_LABEL,
    "keep.agent",
    "keep.session_id",
    "keep.pending_session_id",
    "keep.session_file",
    "t3.agent",
    "t3.session_id",
    "t3.session_file",
];

/// Label with the process that a terminal's agent ran under, see [`AgentRoot`].
const AGENT_ROOT_LABEL: &str = "keep.agent_root";
/// How long the startup files of a new shell may run. What runs longer is a command of the user.
const LOST_SHELL_START_MS: i64 = 15_000;
const LOST_SHELL_RETRY_MS: i64 = 500;

#[derive(Clone, Copy, Debug)]
pub struct LostShell {
    pub(crate) first_seen: i64,
    /// It was seen idle, so an agent that runs in it later is a new one and not started by Core.
    idle: bool,
    /// The user works in it, so it is not closed.
    used: bool,
}

/// The agent seen in a terminal and the root process of the terminal then. Core keeps the labels when
/// it loses a terminal (reboot, crash, `server stop`) and starts it again as a shell, so a shell under
/// another root process means that the agent died with the terminal. Under the same one the user quit.
#[derive(Clone, Debug, PartialEq, Eq)]
struct AgentRoot {
    agent: String,
    /// 0 if it was not recorded, but the process is known to be gone.
    pid: u32,
    /// The terminal had a status report. Core forgets that when it starts a terminal again, which
    /// tells the two apart when the new process has the same pid.
    reported: bool,
}

impl AgentRoot {
    fn of(term: &CoreTerminal, agent: &str) -> Option<Self> {
        Some(Self {
            agent: agent.to_string(),
            pid: term.spawn_pid?,
            reported: term.ever_reported,
        })
    }

    fn from_label(term: &CoreTerminal) -> Option<Self> {
        let mut parts = term.labels.get(AGENT_ROOT_LABEL)?.split(':');
        Some(Self {
            agent: parts.next().filter(|a| !a.is_empty())?.to_string(),
            pid: parts.next()?.parse().ok()?,
            reported: parts.next() == Some("reported"),
        })
    }

    fn to_label(&self) -> String {
        let reported = if self.reported { ":reported" } else { "" };
        format!("{}:{}{reported}", self.agent, self.pid)
    }

    /// Whether `term` runs another process now.
    fn is_gone(&self, term: &CoreTerminal) -> bool {
        term.spawn_pid != Some(self.pid) || (self.reported && !term.ever_reported)
    }
}

/// The agent that runs in a terminal by its status report or its process only. Labels, the document
/// and the command that the terminal was started with can be from an earlier one.
fn running_agent(term: &CoreTerminal) -> Option<String> {
    let is_agent = |kind: &String| !kind.is_empty() && kind != "shell";
    if term.has_live_agent_status {
        return Some(detect_agent_kind(&term.app)).filter(is_agent);
    }
    if terminal_program_is_shell(term) {
        return None;
    }
    Some(detect_agent_from_argv(&term.fg_argv))
        .filter(is_agent)
        .or_else(|| Some(detect_agent_kind(&term.program)).filter(is_agent))
}

fn label_of<'a>(term: &'a CoreTerminal, keys: [&str; 2]) -> Option<&'a str> {
    keys.iter().find_map(|k| {
        term.labels
            .get(*k)
            .map(|v| v.trim())
            .filter(|v| !v.is_empty())
    })
}

fn has_labelled_conversation(term: &CoreTerminal) -> bool {
    label_of(term, ["keep.session_id", "t3.session_id"]).is_some()
        || label_of(term, ["keep.session_file", "t3.session_file"]).is_some()
        || term.labels.contains_key("keep.pending_session_id")
}

struct LostAgent {
    agent: String,
    /// The conversation is the one that the session has.
    in_row: bool,
}

/// The agents of a tab that died with their terminal, by terminal. Only those whose conversation is
/// still known, from the labels or from `sess`.
fn lost_agents(
    tab_panes: &[&CorePane],
    terminals: &BTreeMap<String, CoreTerminal>,
    sess: Option<&SessionAggregate>,
) -> BTreeMap<String, LostAgent> {
    let mut row_agent = sess
        .filter(|s| s.transcript_id().is_some() || s.transcript_file().is_some())
        .and_then(|s| s.live_agent());
    let mut lost = BTreeMap::new();
    for pane in tab_panes {
        let Some(term) = pane.terminal.as_ref().and_then(|a| terminals.get(a)) else {
            continue;
        };
        let Some(root) = AgentRoot::from_label(term).filter(|root| root.is_gone(term)) else {
            continue;
        };
        if term.term_state == "finished" || running_agent(term).is_some() {
            continue;
        }
        let labelled = has_labelled_conversation(term);
        let id = label_of(term, ["keep.session_id", "t3.session_id"]);
        let in_row = row_agent == Some(root.agent.as_str())
            // The label of agy can name a sub-agent of the conversation.
            && (!labelled || root.agent == "agy" || id == sess.and_then(|s| s.transcript_id()));
        if in_row {
            row_agent = None;
        }
        if in_row || labelled {
            let agent = root.agent;
            lost.insert(term.address.clone(), LostAgent { agent, in_row });
        }
    }
    lost
}

/// A session of a daemon that did not write [`AGENT_ROOT_LABEL`]: the terminal to write it to if the
/// agent died with it before this daemon started. The missing report tells: a quit agent leaves one.
fn unrecorded_lost_agent(
    tab_panes: &[&CorePane],
    terminals: &BTreeMap<String, CoreTerminal>,
    sess: &SessionAggregate,
    started_at: i64,
) -> Vec<(String, AgentRoot)> {
    let terms: Vec<_> = tab_panes
        .iter()
        .filter_map(|p| Some((*p, terminals.get(p.terminal.as_ref()?)?)))
        .collect();
    let is_shell =
        |p: &CorePane, t: &CoreTerminal| is_idle_shell_eligible_for_label_cleanup(t, Some(p));
    let row_agent = sess
        .live_agent()
        .filter(|_| sess.transcript_id().is_some() || sess.transcript_file().is_some())
        .filter(|_| {
            terms
                .iter()
                .all(|(p, t)| is_shell(p, t) && !has_labelled_conversation(t))
        });
    let candidates = terms.iter().filter(|(p, t)| {
        is_shell(p, t)
            && !t.labels.contains_key(AGENT_ROOT_LABEL)
            && !t.ever_reported
            && t.spawn_pid.is_some()
            && t.created_ms.is_some_and(|ms| ms < started_at)
    });
    let gone = |t: &CoreTerminal, agent: &str| {
        let agent = detect_agent_kind(agent);
        (!agent.is_empty() && agent != "shell").then(|| {
            let root = AgentRoot {
                agent,
                pid: 0,
                reported: false,
            };
            (t.address.clone(), root)
        })
    };
    if let Some(agent) = row_agent {
        return candidates
            .take(1)
            .filter_map(|(_, t)| gone(t, agent))
            .collect();
    }
    candidates
        .filter(|(_, t)| has_labelled_conversation(t))
        .filter_map(|(_, t)| gone(t, label_of(t, ["keep.agent", "t3.agent"])?))
        .collect()
}

/// `snap` as if the agents in `lost` still ran, for what decides by the running program.
fn with_lost_agents(snap: &CoreSnapshot, lost: &BTreeMap<String, LostAgent>) -> CoreSnapshot {
    let mut snap = snap.clone();
    for (addr, lost) in lost {
        if let Some(term) = snap.terminals.get_mut(addr) {
            term.app = lost.agent.clone();
            term.agent = lost.agent.clone();
            term.has_live_agent_status = true;
        }
    }
    snap
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ShellUse {
    Untouched,
    /// Something runs in it: its startup files, or a command.
    Busy,
    Used,
}

/// Whether the screen of a shell shows more than its first prompt: a command leaves the prompt that
/// it was typed at above the current one. Only the first word is compared, because the rest of a
/// prompt can change (folder, branch), and no digits, because it can start with the time.
fn screen_shows_used_shell(text: &str) -> bool {
    let first_word = |l: &str| -> Option<String> {
        let word = l.split_whitespace().next()?;
        Some(
            word.chars()
                .map(|c| if c.is_ascii_digit() { '0' } else { c })
                .collect(),
        )
    };
    // Core can show the last screen of the lost program above its new shell.
    let mut words = text
        .lines()
        .rev()
        .take_while(|l| !l.trim().starts_with("-- the program above ended"))
        .filter_map(first_word);
    let prompt = words.next();
    prompt.is_some_and(|prompt| words.any(|w| w == prompt))
}

async fn shell_use(core_client: &CoreClient, addr: &str) -> ShellUse {
    let Ok(detail) = core_client.get_terminal(addr).await else {
        return ShellUse::Busy;
    };
    let record = ["terminal", "record"]
        .iter()
        .find_map(|k| detail.get(*k).filter(|v| v.is_object()))
        .unwrap_or(&detail);
    let (root, foreground) = (record.get("pid"), record.pointer("/foreground/pid"));
    if foreground.is_none_or(Value::is_null) || root != foreground {
        return ShellUse::Busy;
    }
    let cwd = record.pointer("/foreground/cwd").filter(|c| !c.is_null());
    if cwd.is_some() && cwd != record.get("cwd") {
        return ShellUse::Used;
    }
    match core_client.read_terminal(addr, 200).await {
        Ok(text) if screen_shows_used_shell(&text) => ShellUse::Used,
        Ok(_) => ShellUse::Untouched,
        Err(_) => ShellUse::Busy,
    }
}

/// Writes [`AGENT_ROOT_LABEL`], and removes the other agent labels of `clear`.
async fn write_agent_root(
    core_client: &CoreClient,
    addr: &str,
    clear: Option<&CoreTerminal>,
    root: &AgentRoot,
) -> Result<bool, String> {
    let mut patch: BTreeMap<String, String> = STALE_AGENT_LABELS
        .iter()
        .filter(|k| clear.is_some_and(|t| t.labels.contains_key(**k)))
        .map(|k| (k.to_string(), String::new()))
        .collect();
    let expected = patch
        .keys()
        .map(|k| (k.clone(), clear.and_then(|t| t.labels.get(k).cloned())))
        .collect();
    patch.insert(AGENT_ROOT_LABEL.to_string(), root.to_label());
    core_client
        .update_terminal_labels_if_current(addr, patch, &expected, |t, _| {
            let agent = running_agent(t);
            t.term_state != "finished"
                && if root.pid == 0 {
                    agent.is_none()
                } else {
                    agent.as_ref() == Some(&root.agent) && t.spawn_pid == Some(root.pid)
                }
        })
        .await
}

enum LostTab {
    Sleep,
    /// The shell still starts.
    Wait,
    /// It stays as it is, and so does the stored conversation.
    Keep,
}

/// What to do with a tab in which Core started a shell in place of an agent. It sleeps if nothing in
/// it would be closed that the user needs: only shells, and nobody used them.
async fn settle_lost_tab(
    tab_id: &str,
    tab_panes: &[&CorePane],
    snap: &CoreSnapshot,
    lost: &BTreeMap<String, LostAgent>,
    core_client: &CoreClient,
    state: &mut ReconcileState,
    now: i64,
) -> LostTab {
    let mut first_seen = now;
    let mut used = false;
    for addr in lost.keys() {
        let entry = state.lost_shells.entry(addr.clone()).or_insert(LostShell {
            first_seen: now,
            idle: false,
            used: false,
        });
        first_seen = first_seen.min(entry.first_seen);
        used |= entry.used;
    }
    if used || has_live_descendants_in_snapshot(snap, tab_id) {
        return LostTab::Keep;
    }
    let mut result = ShellUse::Untouched;
    for pane in tab_panes {
        let Some(addr) = pane.terminal.as_ref() else {
            continue;
        };
        let Some(term) = snap.terminals.get(addr) else {
            return LostTab::Wait;
        };
        if term.term_state == "finished" {
            continue;
        }
        if !is_idle_shell_eligible_for_label_cleanup(term, Some(pane)) {
            // Core starts an agent again through a shell with a command, so this can be one.
            result = ShellUse::Busy;
            break;
        }
        let shell_use = shell_use(core_client, addr).await;
        if shell_use != ShellUse::Busy
            && let Some(entry) = state.lost_shells.get_mut(addr)
        {
            entry.idle = true;
        }
        match shell_use {
            ShellUse::Untouched => {}
            other => {
                result = other;
                break;
            }
        }
    }
    match result {
        ShellUse::Untouched => LostTab::Sleep,
        ShellUse::Busy if now - first_seen < LOST_SHELL_START_MS => LostTab::Wait,
        _ => {
            for addr in lost.keys() {
                if let Some(entry) = state.lost_shells.get_mut(addr) {
                    entry.used = true;
                }
            }
            LostTab::Keep
        }
    }
}

/// The conversation that the agent hook wrote to the labels of a tab's lead terminal.
struct LabelledConversation {
    terminal: String,
    agent: String,
    id: String,
    file: Option<String>,
}

impl LabelledConversation {
    /// What the row of `sess` keeps of it, so the conversation is known when the terminal is gone.
    fn claim_for(&self, sess: &SessionAggregate) -> LiveTranscriptClaim {
        let same_agent = sess.live_agent() == Some(self.agent.as_str());
        let known_file = sess
            .transcript_file()
            .filter(|_| same_agent && sess.transcript_id() == Some(self.id.as_str()));
        LiveTranscriptClaim {
            agent: Some(self.agent.clone()),
            transcript_id: Some(self.id.clone()),
            transcript_file: self.file.clone().or_else(|| known_file.map(str::to_string)),
            started_at_ms: sess.agent_started_at_ms().filter(|_| same_agent),
        }
    }
}

/// `None` for agy: its label can name a sub-agent, so the probe stores the resolved conversation.
fn labelled_conversation(
    tab_panes: &[&CorePane],
    terminals: &BTreeMap<String, CoreTerminal>,
    best_agent: Option<&str>,
) -> Option<LabelledConversation> {
    let agent = best_agent.filter(|a| !matches!(*a, "" | "shell" | "agy"))?;
    let lead = tab_panes.iter().find_map(|p| {
        let t = terminals.get(p.terminal.as_ref()?)?;
        (detect_terminal_agent_kind(t, Some(p)) == agent).then_some(t)
    })?;
    let label = |keys: [&str; 2]| label_of(lead, keys).map(str::to_string);
    Some(LabelledConversation {
        terminal: lead.address.clone(),
        agent: agent.to_string(),
        id: label(["keep.session_id", "t3.session_id"])?,
        file: label(["keep.session_file", "t3.session_file"]),
    })
}

/// Whether the title and transcript of a session come from `terminal`, a pane of its tab: it is
/// the first agent of the tab, no pane runs an agent now, or the session names its conversation.
pub(crate) fn session_describes_terminal(
    sess: &SessionAggregate,
    tab_panes: &[&CorePane],
    terminals: &BTreeMap<String, CoreTerminal>,
    terminal: &str,
) -> bool {
    let first_agent = tab_panes.iter().find_map(|p| {
        let addr = p.terminal.as_deref()?;
        let kind = detect_terminal_agent_kind(terminals.get(addr)?, Some(p));
        (!kind.is_empty() && kind != "shell").then_some(addr)
    });
    if first_agent.is_none_or(|addr| addr == terminal) {
        return true;
    }
    let has_label = |keys: [&str; 2], value: Option<&str>| {
        value.is_some_and(|v| {
            terminals.get(terminal).is_some_and(|t| {
                keys.iter()
                    .any(|k| t.labels.get(*k).is_some_and(|l| l.trim() == v))
            })
        })
    };
    has_label(["keep.session_id", "t3.session_id"], sess.transcript_id())
        || has_label(
            ["keep.session_file", "t3.session_file"],
            sess.transcript_file(),
        )
}

fn should_clear_jsonl_title(
    base_state: &SessionAggregate,
    is_new: bool,
    has_dormant_pane: bool,
    has_live_term_tab: bool,
    live_sum: &TabLiveSummary,
    cur_panes: &[&CorePane],
    terminals: &BTreeMap<String, CoreTerminal>,
) -> bool {
    if is_new
        || base_state.title_source() == "manual"
        || base_state.is_dormant()
        || has_dormant_pane
        || !has_live_term_tab
        || base_state.jsonl_title().is_empty()
        || live_sum.max_turn != 0
        || live_sum.status != "idle"
    {
        return false;
    }
    resolve_lead_agent_info(
        cur_panes,
        terminals,
        live_sum.best_agent.as_deref(),
        Some(LiveClaimRef::from_session(base_state)),
        base_state.snapshot(),
    )
    .is_some_and(|(_, lead_term, sid, sfile)| {
        lead_term.is_some_and(|t| t.term_state != "finished") && sid.is_empty() && sfile.is_empty()
    })
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
fn maybe_enqueue_title_probe(
    tab_id: &str,
    tab_panes: &[&CorePane],
    terminals: &BTreeMap<String, CoreTerminal>,
    sp_folder: &str,
    snapshot: Option<&SessionSnapshot>,
    title_source: &str,
    live_pane_title: &str,
    best_agent: Option<&str>,
    status: &str,
    max_turn: i64,
    rec_created_at: i64,
    claimed_by_tab: &HashMap<String, (BTreeSet<String>, BTreeSet<String>)>,
    jsonl_title_checked_at: i64,
    session_discovery_checked_at: i64,
    now: i64,
    state: &mut ReconcileState,
    pending_enrich: &mut Vec<PendingEnrichTask>,
) {
    let empty_snap = CoreSnapshot::default();
    let empty_sessions = BTreeMap::new();
    let mut claimed_cache = Some(claimed_by_tab.clone());
    enqueue_tab_probes(
        tab_id,
        tab_panes,
        terminals,
        sp_folder,
        None,
        snapshot,
        title_source,
        live_pane_title,
        best_agent,
        status,
        max_turn,
        rec_created_at,
        None,
        &empty_snap,
        &empty_sessions,
        &mut claimed_cache,
        jsonl_title_checked_at,
        session_discovery_checked_at,
        false,
        now,
        state,
        pending_enrich,
    );
}

type ClaimedSessionsCache = HashMap<String, (BTreeSet<String>, BTreeSet<String>)>;

#[allow(clippy::too_many_arguments)]
fn enqueue_tab_probes(
    tab_id: &str,
    tab_panes: &[&CorePane],
    terminals: &BTreeMap<String, CoreTerminal>,
    sp_folder: &str,
    sess: Option<&SessionAggregate>,
    snapshot: Option<&SessionSnapshot>,
    title_source: &str,
    live_pane_title: &str,
    best_agent: Option<&str>,
    status: &str,
    max_turn: i64,
    rec_created_at: i64,
    agent_started_at_ms: Option<i64>,
    snap_for_claims: &CoreSnapshot,
    sessions_for_claims: &BTreeMap<String, SessionAggregate>,
    claimed_cache: &mut Option<ClaimedSessionsCache>,
    jsonl_title_checked_at: i64,
    session_discovery_checked_at: i64,
    enable_live_claim: bool,
    now: i64,
    state: &mut ReconcileState,
    pending_enrich: &mut Vec<PendingEnrichTask>,
) -> Option<i64> {
    let Some((ag_kind, lead_term, sid, sfile)) = resolve_lead_agent_info(
        tab_panes,
        terminals,
        best_agent,
        sess.map(LiveClaimRef::from_session),
        snapshot,
    ) else {
        state.live_claim_checked_at.remove(tab_id);
        return None;
    };

    let tab_cwd = lead_term
        .map(|t| t.cwd.as_str())
        .filter(|c| !c.trim().is_empty())
        .or_else(|| {
            snapshot
                .map(|s| s.cwd.as_str())
                .filter(|c| !c.trim().is_empty())
        })
        .or_else(|| {
            tab_panes
                .iter()
                .find(|p| !p.cwd.trim().is_empty())
                .map(|p| p.cwd.as_str())
        })
        .unwrap_or(sp_folder)
        .to_string();

    // F-12: Live hookless session claim runs independently of manual title / non-empty PTY title / 30s db_fresh.
    let need_live_claim = enable_live_claim
        && lead_term.is_some_and(|t| t.term_state != "finished")
        && (sid.is_empty() || (ag_kind != "agy" && sfile.is_empty()))
        && !tab_cwd.is_empty();
    let (want_live_claim, live_claim_due) = if need_live_claim {
        let (last_claim_at, attempts) = state
            .live_claim_checked_at
            .get(tab_id)
            .copied()
            .unwrap_or((0, 0));
        let retry_ms = live_claim_retry_ms(attempts);
        if last_claim_at == 0 || now - last_claim_at >= retry_ms {
            let next_attempts = attempts.saturating_add(1);
            state
                .live_claim_checked_at
                .insert(tab_id.to_string(), (now, next_attempts));
            (true, Some(now + live_claim_retry_ms(next_attempts)))
        } else {
            (false, Some(last_claim_at + retry_ms))
        }
    } else {
        state.live_claim_checked_at.remove(tab_id);
        (false, None)
    };

    let raw_label_sid = lead_term
        .and_then(|t| {
            t.labels
                .get("keep.session_id")
                .or_else(|| t.labels.get("t3.session_id"))
        })
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    let pending_label_sid = if ag_kind == "agy" {
        match lead_term {
            Some(t) => t.labels.get("keep.pending_session_id"),
            None => snapshot.and_then(|s| s.pending_transcript_id.as_ref()),
        }
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_default()
    } else {
        String::new()
    };
    let pending_fast_retry = if !pending_label_sid.is_empty()
        && pending_label_sid != raw_label_sid
        && pending_label_sid != sid
    {
        let first_seen = match state.pending_sid_first_seen_by_tab.get(tab_id) {
            Some((s, ts)) if s == &pending_label_sid => *ts,
            _ => {
                state
                    .pending_sid_first_seen_by_tab
                    .insert(tab_id.to_string(), (pending_label_sid.clone(), now));
                now
            }
        };
        now - first_seen < 30_000
    } else {
        state.pending_sid_first_seen_by_tab.remove(tab_id);
        false
    };
    let probe_sid = if !pending_label_sid.is_empty() {
        pending_label_sid.clone()
    } else {
        sid.clone()
    };
    let has_stale_agy_sfile = ag_kind == "agy"
        && lead_term.is_some_and(|t| {
            t.labels.contains_key("keep.session_file") || t.labels.contains_key("t3.session_file")
        });
    let expected_lead_labels: BTreeMap<String, Option<String>> = if ag_kind == "agy" {
        if let Some(lt) = lead_term {
            [
                "keep.session_id",
                "keep.pending_session_id",
                "keep.session_file",
                "t3.session_file",
            ]
            .iter()
            .map(|k| ((*k).to_string(), lt.labels.get(*k).cloned()))
            .collect()
        } else {
            BTreeMap::new()
        }
    } else {
        BTreeMap::new()
    };
    let cur_live_agent_ok = sess.is_some_and(|s| {
        s.transcript().agent.as_deref() == Some(ag_kind) && s.transcript_file().is_none()
    });
    let cur_live_sid = sess.and_then(|s| s.transcript_id().map(str::to_string));

    let (last_checked, prev_sid_owned) = match state.tab_enrich_checked_at.get(tab_id) {
        Some((ts, s)) => (*ts, s.clone()),
        None => (
            jsonl_title_checked_at,
            // From before this tick, which can have stored a new label already.
            sessions_for_claims
                .get(tab_id)
                .filter(|s| s.transcript().agent.as_deref() == Some(ag_kind))
                .and_then(|s| s.transcript_id().map(str::to_string))
                .unwrap_or_default(),
        ),
    };
    let prev_sid = prev_sid_owned.as_str();
    let last_raw_sid = state
        .last_probed_raw_sid_by_tab
        .get(tab_id)
        .map(String::as_str)
        .unwrap_or(prev_sid);
    let had_prev_sid = !prev_sid.is_empty();
    let sid_changed = !probe_sid.is_empty() && probe_sid != prev_sid;
    let raw_sid_changed = !probe_sid.is_empty() && probe_sid != last_raw_sid;

    let mut want_title =
        title_source != "manual" && (ag_kind == "agy" || live_pane_title.is_empty() || sid_changed);
    let lead_reported = lead_term.is_some_and(|t| t.reported || t.status != "idle");
    let lead_fg_name = lead_term.map(|t| t.program.as_str()).unwrap_or("");
    // Skip cwd fallback on brand-new untouched or shell-only sessions so they never steal another tab's title.
    if want_title
        && probe_sid.is_empty()
        && sfile.is_empty()
        && ((max_turn == 0 && status == "idle")
            || !can_scan_fallback_sessions(lead_reported, max_turn, lead_fg_name))
    {
        want_title = false;
    }

    if want_title && !raw_sid_changed && last_checked > 0 && now - last_checked < 15_000 {
        want_title = false;
    }

    let want_agy_sync = ag_kind == "agy"
        && !probe_sid.is_empty()
        && (has_stale_agy_sfile
            || !pending_label_sid.is_empty()
            || !cur_live_agent_ok
            || cur_live_sid.as_deref() != Some(probe_sid.as_str()))
        && (raw_sid_changed || last_checked == 0 || now - last_checked >= 15_000);

    let pending_retry_due = if pending_fast_retry && last_checked > 0 && now - last_checked < 15_000
    {
        Some(last_checked + 15_000)
    } else {
        None
    };
    let combined_due = match (live_claim_due, pending_retry_due) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (a, b) => a.or(b),
    };

    if !want_title && !want_live_claim && !want_agy_sync {
        return combined_due;
    }

    let fg_pid = lead_term.and_then(|t| t.foreground_pid);
    let eff_started_at = agent_started_at_ms
        .or_else(|| lead_term.and_then(|t| t.working_since.or(t.created_ms)))
        .unwrap_or(rec_created_at);
    let min_modified_ms = lead_term
        .and_then(|t| t.created_ms)
        .unwrap_or(eff_started_at);

    let key = if ag_kind == "agy" {
        let filter = if probe_sid.is_empty() {
            let claimed_by_tab = claimed_cache.get_or_insert_with(|| {
                collect_claimed_sessions(snap_for_claims, sessions_for_claims)
            });
            Some(build_discovery_filter_for_tab(
                tab_id,
                Some(min_modified_ms),
                Some(eff_started_at),
                fg_pid,
                claimed_by_tab,
            ))
        } else {
            None
        };
        Some(TitleProbeKey::Agy {
            cwd: tab_cwd,
            sid: probe_sid.clone(),
            space_folder: sp_folder.to_string(),
            filter,
        })
    } else if !sfile.is_empty() && want_title {
        Some(TitleProbeKey::JsonlFile {
            ag_kind: ag_kind.to_string(),
            file: sfile,
            cwd: tab_cwd,
            space_folder: sp_folder.to_string(),
        })
    } else if !tab_cwd.is_empty() {
        let claimed_by_tab = claimed_cache
            .get_or_insert_with(|| collect_claimed_sessions(snap_for_claims, sessions_for_claims));
        let filter = build_discovery_filter_for_tab(
            tab_id,
            Some(min_modified_ms),
            Some(eff_started_at),
            fg_pid,
            claimed_by_tab,
        );
        let cache_key = (tab_id.to_string(), ag_kind.to_string(), tab_cwd.clone());
        let cached = state.session_probe_cache.get(&cache_key);
        let cache_fresh = cached.is_some_and(|(ts, _)| *ts > 0 && now - *ts < 30_000);
        let db_fresh =
            session_discovery_checked_at > 0 && now - session_discovery_checked_at < 30_000;
        if let Some((_, cached_file)) = cached.filter(|_| !want_live_claim && cache_fresh) {
            if !cached_file.is_empty() {
                if file_is_excluded(cached_file, &filter) {
                    Some(TitleProbeKey::DiscoverAndJsonl {
                        tab_id: tab_id.to_string(),
                        ag_kind: ag_kind.to_string(),
                        cwd: tab_cwd,
                        space_folder: sp_folder.to_string(),
                        filter,
                    })
                } else {
                    Some(TitleProbeKey::JsonlFile {
                        ag_kind: ag_kind.to_string(),
                        file: cached_file.clone(),
                        cwd: tab_cwd,
                        space_folder: sp_folder.to_string(),
                    })
                }
            } else {
                None
            }
        } else if !want_live_claim && cached.is_none() && db_fresh {
            None
        } else {
            Some(TitleProbeKey::DiscoverAndJsonl {
                tab_id: tab_id.to_string(),
                ag_kind: ag_kind.to_string(),
                cwd: tab_cwd,
                space_folder: sp_folder.to_string(),
                filter,
            })
        }
    } else {
        None
    };

    if want_title || want_agy_sync {
        state
            .tab_enrich_checked_at
            .insert(tab_id.to_string(), (now, sid.clone()));
        if !probe_sid.is_empty() {
            state
                .last_probed_raw_sid_by_tab
                .insert(tab_id.to_string(), probe_sid.clone());
        }
    }
    if let Some(k) = key {
        pending_enrich.push(PendingEnrichTask {
            tab_id: tab_id.to_string(),
            key: k,
            ag_kind: ag_kind.to_string(),
            clear_stale_on_empty: want_title && sid_changed,
            had_prev_sid,
            prev_sid: prev_sid_owned,
            want_title,
            want_live_claim,
            want_agy_sync,
            cur_live_agent_ok,
            cur_live_sid,
            lead_term_addr: lead_term.map(|t| t.address.clone()),
            raw_label_sid,
            pending_label_sid,
            pending_fast_retry,
            has_stale_agy_sfile,
            expected_lead_labels,
            agent_started_at_ms: Some(eff_started_at),
        });
    }
    combined_due
}

fn parse_dormant_pane_snapshot(
    tab_id: &str,
    props: Option<&Value>,
    sp_folder: &str,
    fallback_title: &str,
    now: i64,
) -> Option<SessionSnapshot> {
    let snap_obj = props?.get("snapshot")?.as_object()?;
    let get_s = |k: &str| {
        snap_obj
            .get(k)
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .unwrap_or_default()
    };
    let get_either = |primary: &str, alias: &str| {
        let p = get_s(primary);
        if !p.is_empty() { p } else { get_s(alias) }
    };
    let raw_preview = snap_obj
        .get("previewLines")
        .or_else(|| snap_obj.get("preview_lines"))
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str())
                .collect::<Vec<_>>()
                .join("\n")
        })
        .unwrap_or_default();
    let preview_lines = sanitize_preview_lines(&raw_preview, DORMANT_PREVIEW_LINE_CAP);
    let secondary_panes: Vec<SecondaryPaneSnapshot> = snap_obj
        .get("secondaryPanes")
        .or_else(|| snap_obj.get("secondary_panes"))
        .and_then(|v| serde_json::from_value(v.clone()).ok())
        .unwrap_or_default();
    let pane_layout: Option<PaneLayoutNode> = snap_obj
        .get("paneLayout")
        .or_else(|| snap_obj.get("pane_layout"))
        .and_then(|v| serde_json::from_value(v.clone()).ok());
    let agent = {
        let a = get_s("agent");
        if a.is_empty() { "shell".into() } else { a }
    };
    let cwd = {
        let c = get_s("cwd");
        if c.is_empty() {
            sp_folder.to_string()
        } else {
            c
        }
    };
    let title = {
        let t = get_s("title");
        if t.is_empty() {
            fallback_title.to_string()
        } else {
            t
        }
    };
    Some(SessionSnapshot {
        tab_id: normalize_tab_id(tab_id),
        agent,
        machine: None,
        transcript_id: get_either("transcriptId", "sessionId"),
        pending_transcript_id: {
            let p = get_either("pendingTranscriptId", "pendingSessionId");
            if !p.is_empty() {
                Some(p)
            } else {
                let p2 = get_s("pending_session_id");
                (!p2.is_empty()).then_some(p2)
            }
        },
        transcript_file: get_either("transcriptFile", "sessionFile"),
        transcript_file_exists: snap_obj
            .get("transcriptFileExists")
            .or_else(|| snap_obj.get("sessionFileExists"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        cwd,
        branch: snap_obj
            .get("branch")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        is_scratch: snap_obj
            .get("isScratch")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        title,
        preview_lines,
        captured_at: snap_obj
            .get("capturedAt")
            .and_then(|v| v.as_i64())
            .unwrap_or(now),
        secondary_panes,
        pane_layout,
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum DirGitProbe {
    Git { is_worktree: bool },
    NotGit,
    Unavailable,
}

async fn probe_dir_git_status_async(folder: &str) -> DirGitProbe {
    let trimmed = folder.trim();
    if trimmed.is_empty() {
        return DirGitProbe::Unavailable;
    }
    let dir = Path::new(trimmed);
    if !tokio::fs::metadata(dir)
        .await
        .map(|m| m.is_dir())
        .unwrap_or(false)
    {
        return DirGitProbe::Unavailable;
    }
    let out = match run_git_async(
        Some(dir),
        &["rev-parse", "--git-dir", "--git-common-dir"],
        Duration::from_secs(2),
    )
    .await
    {
        Ok(out) => out,
        Err(GitError::Failed { .. }) => return DirGitProbe::NotGit,
        Err(_) => return DirGitProbe::Unavailable,
    };
    if !out.status.success() {
        return DirGitProbe::NotGit;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let mut lines = stdout.lines().map(str::trim).filter(|s| !s.is_empty());
    let Some(gd_raw) = lines.next() else {
        return DirGitProbe::NotGit;
    };
    let Some(cd_raw) = lines.next() else {
        return DirGitProbe::Git { is_worktree: false };
    };
    let resolve = |raw: &str| -> String {
        let p = Path::new(raw);
        let abs = if p.is_absolute() {
            p.to_path_buf()
        } else {
            dir.join(p)
        };
        let disp = clean_display_path(&abs);
        canonical_folder_key(&disp).unwrap_or(disp)
    };
    let gd = resolve(gd_raw);
    let cd = resolve(cd_raw);
    DirGitProbe::Git {
        is_worktree: !gd.is_empty() && !cd.is_empty() && gd != cd,
    }
}

fn tab_has_alias_or_machine_leak(tab_id: &str, tab_panes: &[&CorePane]) -> bool {
    let bare = normalize_tab_id(tab_id);
    tab_panes.iter().any(|p| {
        if p.mod_name.as_deref() != Some("keep-dormant") {
            return false;
        }
        let Some(props) = p.props.as_ref().and_then(|v| v.as_object()) else {
            return false;
        };
        let bad_tab_id = props
            .get("tabId")
            .and_then(|v| v.as_str())
            .is_some_and(|s| s.contains('/') || s != bare);
        let bad_machine = props
            .get("snapshot")
            .and_then(|v| v.pointer("/machine"))
            .is_some_and(|v| !v.is_null());
        let bad_snap_tid = props
            .get("snapshot")
            .and_then(|v| v.pointer("/tabId"))
            .and_then(|v| v.as_str())
            .is_some_and(|s| s.contains('/') || s != bare);
        bad_tab_id || bad_machine || bad_snap_tid
    })
}

fn root_has_keep_dormant(root: &Value) -> bool {
    let mut has = false;
    fn walk(n: &Value, has: &mut bool) {
        if *has {
            return;
        }
        let Some(obj) = n.as_object() else {
            return;
        };
        let mod_name = obj
            .get("content")
            .and_then(|c| c.get("mod"))
            .or_else(|| obj.get("mod"))
            .and_then(|v| v.as_str());
        if mod_name == Some("keep-dormant") {
            *has = true;
            return;
        }
        if let Some(ch) = obj.get("children").and_then(|v| v.as_array()) {
            for c in ch {
                walk(c, has);
            }
        }
    }
    walk(root, &mut has);
    has
}

fn find_single_keep_dormant_block_mut(
    root: &mut Value,
) -> Option<&mut serde_json::Map<String, Value>> {
    let is_kd = root
        .get("content")
        .and_then(|c| c.get("mod"))
        .and_then(|v| v.as_str())
        == Some("keep-dormant")
        || root.get("mod").and_then(|v| v.as_str()) == Some("keep-dormant");
    if is_kd {
        return root.as_object_mut();
    }
    let ch_len = root
        .get("children")
        .and_then(|v| v.as_array())
        .map_or(0, |a| a.len());
    if ch_len == 1 {
        return root
            .get_mut("children")
            .and_then(|v| v.as_array_mut())
            .and_then(|a| a.first_mut())
            .and_then(find_single_keep_dormant_block_mut);
    }
    None
}

#[allow(clippy::too_many_arguments)]
fn sanitize_keep_dormant_tab_in_doc(
    val: &mut Value,
    tab_id: &str,
    fallback_snap: Option<&SessionSnapshot>,
    sp_folder: &str,
    fallback_title: &str,
    now: i64,
    replace_root_if_needed: bool,
) -> (Vec<String>, bool) {
    let bare = normalize_tab_id(tab_id);
    let Some(spaces) = val.get_mut("spaces").and_then(|v| v.as_array_mut()) else {
        return (Vec::new(), false);
    };
    let mut doc_tids = Vec::new();
    let mut changed = false;
    for sp in spaces.iter_mut() {
        let Some(tabs) = sp.get_mut("tabs").and_then(|v| v.as_array_mut()) else {
            continue;
        };
        for tb in tabs.iter_mut() {
            let tid_match = tb
                .get("id")
                .and_then(|v| v.as_str())
                .is_some_and(|s| s == tab_id || normalize_tab_id(s) == bare);
            if !tid_match {
                continue;
            }
            if let Some(root) = tb.get_mut("root") {
                collect_doc_terminal_ids(root, &mut doc_tids);
                let mut doc_dormant_snap: Option<SessionSnapshot> = None;
                let mut only_clean_keep_dormant = false;
                if doc_tids.is_empty()
                    && let Some(kd_obj) = find_single_keep_dormant_block_mut(root)
                {
                    only_clean_keep_dormant = true;
                    let props_val = if kd_obj.get("content").and_then(|c| c.get("props")).is_some()
                    {
                        kd_obj.get_mut("content").and_then(|c| c.get_mut("props"))
                    } else {
                        kd_obj.get_mut("props")
                    };
                    if let Some(props_obj) = props_val.and_then(|v| v.as_object_mut()) {
                        if props_obj.get("tabId").and_then(|v| v.as_str()) != Some(bare.as_str()) {
                            props_obj.insert("tabId".into(), json!(bare));
                            changed = true;
                        }
                        if let Some(snap_obj) = props_obj
                            .get_mut("snapshot")
                            .and_then(|v| v.as_object_mut())
                        {
                            if snap_obj.get("machine").is_some_and(|v| !v.is_null()) {
                                snap_obj.remove("machine");
                                changed = true;
                            }
                            if snap_obj
                                .get("tabId")
                                .and_then(|v| v.as_str())
                                .is_some_and(|s| s != bare)
                            {
                                snap_obj.insert("tabId".into(), json!(bare));
                                changed = true;
                            }
                        }
                    }
                }
                if replace_root_if_needed && !only_clean_keep_dormant {
                    let mut dummy_panes = Vec::new();
                    collect_doc_dormant_snapshot(
                        root,
                        tab_id,
                        sp_folder,
                        fallback_title,
                        now,
                        &mut doc_dormant_snap,
                        &mut dummy_panes,
                    );
                }
                if replace_root_if_needed && !only_clean_keep_dormant {
                    let mut snap_use =
                        fallback_snap
                            .cloned()
                            .or(doc_dormant_snap)
                            .unwrap_or_else(|| SessionSnapshot {
                                tab_id: bare.clone(),
                                agent: "shell".into(),
                                cwd: sp_folder.to_string(),
                                title: fallback_title.to_string(),
                                captured_at: now,
                                ..Default::default()
                            });
                    snap_use.tab_id = bare.clone();
                    snap_use.machine = None;
                    let snap_val = serde_json::to_value(&snap_use).unwrap_or(Value::Null);
                    let prev_root = root.clone();
                    *root = build_keep_dormant_root(&bare, snap_val, Some(&prev_root), None);
                    changed = true;
                }
            }
            return (doc_tids, changed);
        }
    }
    (doc_tids, changed)
}

fn collect_doc_dormant_snapshot(
    node: &Value,
    tab_id: &str,
    sp_folder: &str,
    fallback_title: &str,
    now: i64,
    out_snap: &mut Option<SessionSnapshot>,
    _seen: &mut Vec<String>,
) {
    let Some(obj) = node.as_object() else {
        return;
    };
    if let Some(ch) = obj.get("children").and_then(|v| v.as_array()) {
        for c in ch {
            collect_doc_dormant_snapshot(
                c,
                tab_id,
                sp_folder,
                fallback_title,
                now,
                out_snap,
                _seen,
            );
        }
    }
    if out_snap.is_some() {
        return;
    }
    let content = obj.get("content").and_then(|v| v.as_object());
    let mod_name = obj
        .get("mod")
        .or_else(|| content.and_then(|c| c.get("mod")))
        .and_then(|v| v.as_str());
    if matches!(mod_name, Some("keep-dormant") | Some("t3-dormant")) {
        let props = obj
            .get("props")
            .or_else(|| content.and_then(|c| c.get("props")));
        *out_snap = parse_dormant_pane_snapshot(tab_id, props, sp_folder, fallback_title, now);
    }
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub async fn reconcile_local_once(
    store: &Arc<Store>,
    core_client: &CoreClient,
    git_pr: &GitPrWorker,
    events: &EventBus,
    core_id: &str,
    app_home: &Path,
    force_git: bool,
    tab_locks: &Arc<TabLockRegistry>,
    state: &mut ReconcileState,
) -> ReconcileOutcome {
    let local_forest = Arc::new(tokio::sync::RwLock::new(LiveTerminalForest::default()));
    let coordinator = SessionCoordinator::new(
        core_id,
        Arc::clone(store),
        Arc::clone(tab_locks),
        local_forest,
        Some(events.clone()),
    );
    reconcile_local_with_coordinator(
        &coordinator,
        core_client,
        git_pr,
        app_home,
        force_git,
        state,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn reconcile_local_with_coordinator(
    coordinator: &SessionCoordinator,
    core_client: &CoreClient,
    git_pr: &GitPrWorker,
    app_home: &Path,
    force_git: bool,
    state: &mut ReconcileState,
) -> ReconcileOutcome {
    let core_id_owned = coordinator.current_core_id();
    let core_id = core_id_owned.as_str();
    let store = coordinator.store();
    let tab_locks = coordinator.tab_locks();
    let fallback_bus = coordinator.events().is_none().then(|| EventBus::new(16));
    let events: &EventBus = coordinator
        .events()
        .unwrap_or_else(|| fallback_bus.as_ref().expect("fallback bus"));
    let span = tracing::info_span!(
        "worker.reconciler.run",
        force_git = force_git,
        spaces = tracing::field::Empty,
        tabs = tracing::field::Empty,
        sessions_written = tracing::field::Empty,
        finished_tabs = tracing::field::Empty
    );
    async move {
        let now = now_ms();
        if !state.did_startup_reclaim && core_client.snapshot().await.connected {
            state.did_startup_reclaim = true;
            let reclaim_tids = store.take_startup_reclaim_terminals();
            for tid in reclaim_tids {
                let _ = core_client.rm_terminal(&tid).await;
            }
        }

        let mut aliases_scanned = force_git || now - state.last_project_alias_scan_at >= 15_000;
        if aliases_scanned {
            state.last_project_alias_scan_at = now;
            if let Err(error) = store.reconcile_project_aliases(core_id, None, Some(events)) {
                tracing::warn!(%error, "project path reconciliation failed");
            }
        }

        let settings = store.get_settings_map().unwrap_or_default();
        let live = match coordinator.rebuild_live_forest(core_client).await {
            Ok(live) => live,
            Err(error) => {
                tracing::warn!(%error, "could not read sessions; skipping this reconcile");
                return ReconcileOutcome {
                    shared_ctx: None,
                    evaluated_at_ms: now,
                    shell_cleanup_due_at: None,
                    missing_prune_due_at: None,
                    live_claim_due_at: None,
                    title_settle_due_at: None,
                    closed_worktree_candidates: Vec::new(),
                };
            }
        };
        let snap_ready = live.core.connected && live.core.terminals_loaded;
        let child_signals_by_tab: HashMap<String, ChildTickSignals> = live
            .core
            .spaces
            .iter()
            .filter(|sp| sp.machine.is_none())
            .flat_map(|sp| sp.tabs.iter())
            .map(|t| {
                let baseline = live
                    .tables
                    .sessions
                    .get(&t.id)
                    .and_then(|s| s.child_baseline());
                (
                    t.id.clone(),
                    live.forest
                        .child_signals_for_tab(&t.id, baseline, snap_ready),
                )
            })
            .collect();
        let snap = live.core;
        let tables = live.tables;
        drop(live.forest);
        let mut cur_sessions = tables.sessions.clone();
        let mut cur_projects = tables.projects.clone();
        let deleted_tabs = &tables.deleted_tabs;
        let deleted_projects = &tables.deleted_projects;
        let git_cache = &tables.git_cache;

        let mut earlier_layout = observe_layout(store, &snap);
        if let Some(survey) = &mut earlier_layout {
            // Before the tabs are reconciled: one of them can have this id for a new terminal.
            for tid in std::mem::take(&mut survey.foreign_terminal_ids) {
                let guard = tab_locks.try_lock(&tid).filter(|_| snap.terminals_loaded);
                let Some(guard) = guard else {
                    survey.foreign_terminal_ids.push(tid);
                    continue;
                };
                match give_new_id_locked(&guard, coordinator).await {
                    Ok(Some(renamed)) => {
                        cur_sessions.remove(&tid);
                        survey.earlier.remove(&tid);
                        survey.earlier.insert(renamed.id().to_string());
                        cur_sessions.insert(renamed.id().to_string(), renamed);
                        state.last_live_views.remove(&tid);
                    }
                    Ok(None) => {}
                    Err(error) => tracing::warn!(%error, tab = %tid, "could not rename a session"),
                }
            }
        }

        let mut local_spaces = 0_i64;
        let mut total_tabs = 0_i64;
        let mut sessions_written = 0_i64;

        let poll_secs = settings
            .get("prPollSeconds")
            .and_then(|v| v.as_i64())
            .unwrap_or(60)
            .clamp(5, 3600);
        let tctx = coordinator.transition_ctx(now);

        // F-24: Backfill-prune stale non-custom managed-worktree / linked-worktree project rows.
        let stale_wt_keys: Vec<String> = cur_projects
            .iter()
            .filter_map(|(pkey, proj)| {
                if proj.machine.is_some() || proj.custom_name || proj.custom_color {
                    return None;
                }
                if is_managed_worktree_folder(&proj.folder, &settings) {
                    return Some(pkey.clone());
                }
                let norm_f = normalize_folder(&proj.folder);
                let canon_f = canonical_folder_key(&proj.folder).unwrap_or_else(|| norm_f.clone());
                let gi = git_cache
                    .get(&format!("local::{}", canon_f))
                    .or_else(|| git_cache.get(&format!("local::{}", norm_f)))
                    .or_else(|| git_cache.get(&format!("local::{}", proj.folder)));
                gi.is_some_and(|g| g.is_git && g.is_worktree)
                    .then(|| pkey.clone())
            })
            .collect();
        for pkey in stale_wt_keys {
            if store
                .remove_project_with_bus(core_id, &pkey, false, Some(events))
                .is_ok()
            {
                cur_projects.remove(&pkey);
            }
        }

        // Prune tracked terminal state for addresses no longer present in CoreSnapshot.
        state
            .prior_agent_by_term
            .retain(|addr, _| snap.terminals.contains_key(addr));
        state
            .shell_idle_since_by_term
            .retain(|addr, _| snap.terminals.contains_key(addr));
        state
            .lost_shells
            .retain(|addr, _| snap.terminals.contains_key(addr));
        state.turn_obs_by_term.retain(|addr, o| {
            if snap.terminals.contains_key(addr) {
                o.missing_since = None;
                return true;
            }
            now - *o.missing_since.get_or_insert(now) < TURN_OBS_ABSENT_GRACE_MS
        });

        let doc_proj = snap
            .raw_doc
            .as_deref()
            .map(crate::domain::doc_canonical::project_runtime_doc);
        let mut panes_by_tab: HashMap<String, Vec<&CorePane>> = HashMap::new();
        for p in &snap.panes {
            if doc_proj
                .as_ref()
                .is_some_and(|pr| pr.redundant_adopt_pane_ids.contains(&p.pane))
            {
                continue;
            }
            panes_by_tab.entry(p.tab.clone()).or_default().push(p);
        }
        let mut claimed_cache: Option<ClaimedSessionsCache> = None;

        let mut folders_to_refresh = Vec::new();
        let mut seen_refresh_keys: HashSet<String> = HashSet::new();
        let mut push_refresh_folder = |folder: &str| {
            let trimmed = folder.trim();
            if trimmed.is_empty() {
                return;
            }
            let dedup_key = normalize_folder(trimmed);
            if seen_refresh_keys.insert(dedup_key) {
                folders_to_refresh.push(trimmed.to_string());
            }
        };
        let mut finished_tabs = Vec::new();
        let mut active_tab_ids = HashSet::new();
        if let Some(pr) = &doc_proj {
            for raw_tid in &pr.raw_tab_ids {
                active_tab_ids.insert(raw_tid.clone());
            }
        }
        let active_handoff_tabs: HashSet<String> = store
            .list_active_handoff_transfers()
            .unwrap_or_default()
            .into_iter()
            // The thread of a peer can have the same tab id as one of this machine.
            .filter(|tr| {
                tr.src_machine == "local"
                    && matches!(tr.status.as_str(), "running" | "staged" | "activated")
            })
            .map(|tr| normalize_tab_id(&tr.src_tab_id))
            .collect();
        let mut pending_enrich = Vec::new();
        let mut shell_cleanup_due_at: Option<i64> = None;
        let mut missing_prune_due_at: Option<i64> = None;
        let mut live_claim_due_at: Option<i64> = None;
        let mut title_settle_due_at: Option<i64> = None;

        // Only reconcile local spaces on this daemon (remote machines own their own SQLite)
        for (sp_idx, sp) in snap.spaces.iter().enumerate() {
            if sp.machine.is_some() {
                continue;
            }
            if doc_proj
                .as_ref()
                .is_some_and(|pr| !pr.winning_space_indices.contains(&sp_idx))
            {
                continue;
            }
            local_spaces += 1;
            push_refresh_folder(&sp.folder);

            // Auto-register project when folder is a real local workspace directory (excluding linked worktrees on Tick 1)
            if sp.name != "No project"
                && let Some((pkey, norm_sp_folder)) = canonical_project_identity(&sp.folder) {
                    if norm_sp_folder != sp.folder {
                        // The sidebar also looks up Git metadata by the registered
                        // folder, which may be a subdirectory of the Git root.
                        push_refresh_folder(&norm_sp_folder);
                    }
                    if !aliases_scanned
                        && !cur_projects.contains_key(&pkey)
                        && !deleted_projects.contains(&pkey)
                    {
                        aliases_scanned = true;
                        state.last_project_alias_scan_at = now;
                        match store.reconcile_project_aliases(core_id, None, Some(events)) {
                            Ok(true) => {
                                cur_projects = store.list_projects().unwrap_or(cur_projects);
                            }
                            Ok(false) => {}
                            Err(error) => {
                                tracing::warn!(%error, "project path reconciliation failed");
                            }
                        }
                    }
                    if !cur_projects.contains_key(&pkey)
                        && !deleted_projects.contains(&pkey)
                        && !is_scratch_folder(&norm_sp_folder, &settings)
                        && !is_managed_worktree_folder(&norm_sp_folder, &settings)
                        && tokio::fs::metadata(&norm_sp_folder)
                            .await
                            .map(|m| m.is_dir())
                            .unwrap_or(false)
                    {
                        let lex_folder = normalize_folder(&sp.folder);
                        let gi = git_cache
                            .get(&format!("local::{}", norm_sp_folder))
                            .or_else(|| git_cache.get(&format!("local::{}", lex_folder)));
                        let (allow_home, is_linked_wt, probe_ok) = if let Some(g) = gi {
                            (g.is_git || g.common_dir.is_some(), g.is_worktree, true)
                        } else {
                            match probe_dir_git_status_async(&norm_sp_folder).await {
                                DirGitProbe::Git { is_worktree } => (true, is_worktree, true),
                                DirGitProbe::NotGit => (false, false, true),
                                DirGitProbe::Unavailable => (false, false, false),
                            }
                        };
                        if probe_ok
                            && !is_linked_wt
                            && (!is_home_folder(&norm_sp_folder) || allow_home)
                        {
                            let norm_clone = norm_sp_folder.clone();
                            let app_home_clone = app_home.to_path_buf();
                            let favicon_path = tokio::task::spawn_blocking(move || {
                                detect_project_favicon(&norm_clone, &app_home_clone)
                                    .unwrap_or_default()
                            })
                            .await
                            .unwrap_or_default();
                            let sp_name_opt = (!sp.name.trim().is_empty())
                                .then(|| sp.name.trim().to_string());
                            let spec = ProjectUpsertSpec {
                                folder: norm_sp_folder,
                                name: sp_name_opt,
                                custom_name: None,
                                color: None,
                                custom_color: None,
                                allow_home_git: allow_home,
                                is_home_git: allow_home,
                                favicon_path,
                                refresh_favicon: false,
                                default_sort_order: 0,
                                is_auto_reconcile: true,
                                now_ms: now,
                            };
                            match store.transition_project(
                                core_id,
                                &pkey,
                                MutationPolicy::UpsertIfNotDeleted,
                                Some(events),
                                |pctx| {
                                    let mut spec_tx = spec.clone();
                                    spec_tx.default_sort_order = pctx.next_sort_order;
                                    let Some(rec) = apply_project_upsert(
                                        pctx.existing.as_ref(),
                                        pctx.is_deleted,
                                        &spec_tx,
                                        &settings,
                                        &pctx.other_colors,
                                    )?
                                    else {
                                        return Ok(None);
                                    };
                                    let changed = pctx.existing.as_ref() != Some(&rec);
                                    Ok(Some((rec, changed)))
                                },
                            ) {
                                Ok((Some(rec), Some(_))) => {
                                    cur_projects.insert(pkey, rec);
                                }
                                Ok(_) | Err(StoreMutationError::Domain(DomainError::ProjectDeleted(_))) => {}
                                Err(e) => {
                                    tracing::warn!(error = %e, key = %pkey, "auto-upsert project failed");
                                }
                            }
                        }
                    }
                }

            for (tb_idx, tab) in sp.tabs.iter().enumerate() {
                // Record live presence BEFORE try_lock so in-flight ops never trigger missing-tab/cache pruning.
                active_tab_ids.insert(tab.id.clone());
                if doc_proj
                    .as_ref()
                    .is_some_and(|pr| !pr.winning_tab_occurrences.contains(&(sp_idx, tb_idx)))
                {
                    continue;
                }
                let Some(_tab_guard) = tab_locks.try_lock(&tab.id) else {
                    if let Some((_, since_ms)) = state.pending_auto_title_by_tab.get(&tab.id) {
                        let due = (*since_ms + AUTO_TITLE_SETTLE_DEBOUNCE_MS).max(now + 100);
                        title_settle_due_at =
                            Some(title_settle_due_at.map(|c| c.min(due)).unwrap_or(due));
                    }
                    continue;
                };
                if active_handoff_tabs.contains(&normalize_tab_id(&tab.id)) {
                    // Preserve Frozen Viewport & live backing PTY while an active handoff owns this tab.
                    continue;
                }
                if earlier_layout
                    .as_ref()
                    .is_some_and(|s| s.foreign_terminal_ids.contains(&tab.id))
                {
                    // It is not known yet whether this is the tab of the stored session.
                    continue;
                }
                if !cur_sessions.contains_key(&tab.id)
                    && deleted_tabs.contains(&tab.id)
                    && !coordinator
                        .reopen_tab_locked(&_tab_guard, core_client, &snap)
                        .await
                        .unwrap_or(false)
                {
                    continue;
                }
                total_tabs += 1;
                let tab_panes = panes_by_tab
                    .get(&tab.id)
                    .cloned()
                    .unwrap_or_default();
                if cur_sessions.contains_key(&tab.id) {
                    crate::workers::pending_prs::ingest_push_labels(
                        store,
                        core_client,
                        &snap,
                        &tab.id,
                        &tab_panes,
                        Some(coordinator),
                    )
                    .await;
                }

                // Heal legacy `t3-dormant` / half-unloaded `unloaded=1` tabs & F-17(c) alias prefixes in docs.json.
                let existing_sess_pre = cur_sessions.get(&tab.id);
                let any_live_term_pre = tab_panes.iter().any(|p| {
                    p.terminal
                        .as_deref()
                        .and_then(|addr| snap.terminals.get(addr))
                        .is_some_and(|t| t.term_state != "finished")
                });
                let has_legacy_dormant_pre = tab_panes
                    .iter()
                    .any(|p| p.mod_name.as_deref() == Some("t3-dormant"));
                let has_residual_term_pane = tab_panes.iter().any(|p| p.terminal.is_some());
                let need_unloaded_doc_heal = !any_live_term_pre
                    && (has_legacy_dormant_pre
                        || (existing_sess_pre.is_some_and(|s| s.is_dormant())
                            && (!tab_panes
                                .iter()
                                .any(|p| p.mod_name.as_deref() == Some("keep-dormant"))
                                || has_residual_term_pane)));
                let need_prefix_scrub = tab_has_alias_or_machine_leak(&tab.id, &tab_panes);
                if snap.connected
                    && snap.doc_loaded
                    && (need_unloaded_doc_heal || need_prefix_scrub)
                {
                    let tid_heal = tab.id.clone();
                    let fb_snap_heal = existing_sess_pre.and_then(|s| s.snapshot().cloned());
                    let sp_folder_heal = sp.folder.clone();
                    let fb_title_heal = existing_sess_pre
                        .map(|s| s.title().to_string())
                        .unwrap_or_else(|| tab.name.clone());
                    if let Ok(doc_tids) = core_client
                        .update_herdr_app_doc(|existed, val| {
                            if !existed {
                                return Ok((Vec::new(), false));
                            }
                            let (tids, changed) = sanitize_keep_dormant_tab_in_doc(
                                val,
                                &tid_heal,
                                fb_snap_heal.as_ref(),
                                &sp_folder_heal,
                                &fb_title_heal,
                                now,
                                need_unloaded_doc_heal,
                            );
                            Ok((if changed { tids } else { Vec::new() }, changed))
                        })
                        .await
                    {
                        for tid_rm in doc_tids {
                            let _ = core_client.rm_terminal(&tid_rm).await;
                        }
                    }
                }

                // Re-read snap if doc healing updated CoreClient snapshot cleanly.
                let healed_snap = if need_unloaded_doc_heal || need_prefix_scrub {
                    Some(core_client.snapshot().await)
                } else {
                    None
                };
                let eff_snap = healed_snap.as_ref().unwrap_or(&snap);
                let eff_tab_panes: Vec<&CorePane> = if healed_snap.is_some() {
                    eff_snap.panes.iter().filter(|p| p.tab == tab.id).collect()
                } else {
                    tab_panes
                };

                // F-11: Clear sticky agent labels & volatile caches once a pane settles back to an
                // interactive shell (either immediately after observing a prior agent or after 2.5s idle shell).
                let mut mutated_labels = false;
                let mut refresh_tab_snap = false;
                let lost = lost_agents(&eff_tab_panes, &eff_snap.terminals, existing_sess_pre);
                if !lost.is_empty()
                    && let Some(sess) = existing_sess_pre.filter(|s| !s.is_dormant())
                    && eff_snap.connected
                    && eff_snap.terminals_loaded
                {
                    match settle_lost_tab(&tab.id, &eff_tab_panes, eff_snap, &lost, core_client, state, now)
                        .await
                    {
                        LostTab::Sleep => {
                            match unload_tab(&_tab_guard, coordinator, core_client, &tab.id, Unload::LostAgent)
                                .await
                            {
                                Ok(Some(applied)) => {
                                    tracing::info!(tab = %tab.id, "a thread sleeps: Core lost its terminal");
                                    sessions_written += 1;
                                    state.last_live_views.insert(tab.id.clone(), applied.view);
                                    cur_sessions.insert(tab.id.clone(), applied.aggregate);
                                }
                                // The user did something in the tab meanwhile.
                                Ok(None) => {
                                    for addr in lost.keys() {
                                        if let Some(entry) = state.lost_shells.get_mut(addr) {
                                            entry.used = true;
                                        }
                                    }
                                }
                                Err(error) => {
                                    tracing::warn!(%error, tab = %tab.id, title = %sess.title(), "could not put a thread to sleep");
                                }
                            }
                            continue;
                        }
                        LostTab::Wait => {
                            let due = now + LOST_SHELL_RETRY_MS;
                            shell_cleanup_due_at =
                                Some(shell_cleanup_due_at.map(|c| c.min(due)).unwrap_or(due));
                            continue;
                        }
                        LostTab::Keep => {}
                    }
                }
                let row_is_lost = lost.values().any(|l| l.in_row);
                let mut restarted_agent = false;
                if eff_snap.connected {
                    if let Some(sess) = existing_sess_pre.filter(|s| !s.is_dormant()) {
                        let found = unrecorded_lost_agent(
                            &eff_tab_panes,
                            &eff_snap.terminals,
                            sess,
                            state.turn_obs_since_ms,
                        );
                        if !found.is_empty() {
                            for (addr, root) in &found {
                                if let Err(error) = write_agent_root(core_client, addr, None, root).await {
                                    tracing::debug!(%error, terminal = %addr, "agent root label skipped");
                                }
                            }
                            let due = now + LOST_SHELL_RETRY_MS;
                            shell_cleanup_due_at =
                                Some(shell_cleanup_due_at.map(|c| c.min(due)).unwrap_or(due));
                            continue;
                        }
                    }
                    for p in &eff_tab_panes {
                        let Some(term) = p
                            .terminal
                            .as_deref()
                            .and_then(|addr| eff_snap.terminals.get(addr))
                        else {
                            continue;
                        };
                        let cur_ag = detect_terminal_agent_kind(term, Some(p));
                        if lost.contains_key(&term.address) {
                            continue;
                        }
                        if term.term_state != "finished"
                            && let Some(agent) = running_agent(term)
                            && let Some(root) = AgentRoot::of(term, &agent)
                            && AgentRoot::from_label(term).as_ref() != Some(&root)
                        {
                            // An agent started in the shell of a lost one has its own conversation.
                            let replaced = state
                                .lost_shells
                                .remove(&term.address)
                                .is_some_and(|l| l.idle);
                            restarted_agent |= replaced;
                            let stale = replaced
                                && label_of(term, ["keep.agent", "t3.agent"])
                                    .is_some_and(|a| detect_agent_kind(a) != agent);
                            match write_agent_root(
                                core_client,
                                &term.address,
                                stale.then_some(term),
                                &root,
                            )
                            .await
                            {
                                Ok(written) => refresh_tab_snap |= written,
                                Err(error) => {
                                    tracing::debug!(%error, terminal = %term.address, "agent root label skipped");
                                }
                            }
                        }
                        if !cur_ag.is_empty() && cur_ag != "shell" {
                            state
                                .prior_agent_by_term
                                .insert(term.address.clone(), cur_ag);
                            state.shell_idle_since_by_term.remove(&term.address);
                        } else if is_idle_shell_eligible_for_label_cleanup(term, Some(p)) {
                            let clear_labels: BTreeMap<String, String> = STALE_AGENT_LABELS
                                .iter()
                                .filter(|k| term.labels.contains_key(**k))
                                .map(|k| ((*k).to_string(), String::new()))
                                .collect();
                            let expected_stale_labels: BTreeMap<String, Option<String>> =
                                STALE_AGENT_LABELS
                                    .iter()
                                    .map(|k| ((*k).to_string(), term.labels.get(*k).cloned()))
                                    .collect();
                            let has_stale_labels = !clear_labels.is_empty();
                            let saw_prior_agent =
                                state.prior_agent_by_term.contains_key(&term.address);
                            let idle_since = *state
                                .shell_idle_since_by_term
                                .entry(term.address.clone())
                                .or_insert(now);
                            if saw_prior_agent || now - idle_since >= 2_500 {
                                let mut cleared_ok = true;
                                if has_stale_labels {
                                    // Herdr terminal.label merges patches; empty string deletes keys.
                                    // Revalidate current snapshot & live terminal state before deleting
                                    // so a replacement agent/SessionStart cannot have fresh labels wiped.
                                    match core_client
                                        .clear_terminal_labels_if_current(
                                            &term.address,
                                            clear_labels,
                                            &expected_stale_labels,
                                            |cur_term, cur_pane| {
                                                is_idle_shell_eligible_for_label_cleanup(
                                                    cur_term, cur_pane,
                                                )
                                            },
                                        )
                                        .await
                                    {
                                        Ok(true) => {
                                            mutated_labels = true;
                                        }
                                        Ok(false) => {
                                            refresh_tab_snap = true;
                                        }
                                        Err(_) => {
                                            cleared_ok = false;
                                        }
                                    }
                                }
                                if cleared_ok && (saw_prior_agent || has_stale_labels) {
                                    state.prior_agent_by_term.remove(&term.address);
                                    state.tab_enrich_checked_at.remove(&tab.id);
                                    state.last_probed_raw_sid_by_tab.remove(&tab.id);
                                    state.live_claim_checked_at.remove(&tab.id);
                                    state
                                        .session_probe_cache
                                        .retain(|(tid, _, _), _| tid != &tab.id);
                                }
                            } else {
                                let due = idle_since + 2_500;
                                shell_cleanup_due_at = Some(
                                    shell_cleanup_due_at
                                        .map(|c| c.min(due))
                                        .unwrap_or(due),
                                );
                            }
                        }
                    }
                }

                // Re-read final snapshot if label cleanup mutated labels or detected a concurrent change.
                let final_tab_snap = if eff_snap.connected && (mutated_labels || refresh_tab_snap) {
                    Some(core_client.snapshot().await)
                } else {
                    None
                };
                let tab_snap = final_tab_snap.as_ref().unwrap_or(eff_snap);
                let cur_panes: Vec<&CorePane> = if final_tab_snap.is_some() {
                    tab_snap.panes.iter().filter(|p| p.tab == tab.id).collect()
                } else {
                    eff_tab_panes
                };

                let live_sum = evaluate_tab_live(&cur_panes, &tab_snap.terminals, tab, now);
                let (turn_started, turn_obs) =
                    detect_turn_starts(
                        &cur_panes,
                        &tab_snap.terminals,
                        &state.turn_obs_by_term,
                        state.turn_obs_since_ms,
                    );
                let cur_tab_name = tab.name.trim().to_string();
                let live_pane_title =
                    extract_live_pane_title(&cur_panes, &tab_snap.terminals, &sp.folder);
                let first_msg_title =
                    extract_live_first_message(&cur_panes, &tab_snap.terminals, &sp.folder);

                let dormant_pane = cur_panes.iter().find(|p| {
                    matches!(
                        p.mod_name.as_deref(),
                        Some("keep-dormant") | Some("t3-dormant")
                    )
                });
                let has_keep_dormant = cur_panes
                    .iter()
                    .any(|p| p.mod_name.as_deref() == Some("keep-dormant"));
                let all_panes_detached = cur_panes.iter().all(|p| p.terminal.is_none());

                let has_live_term_tab = cur_panes.iter().any(|p| {
                    p.terminal
                        .as_deref()
                        .and_then(|addr| tab_snap.terminals.get(addr))
                        .is_some_and(|t| t.term_state != "finished")
                });
                let resolved_workspace_folder = {
                    let sp_trimmed = sp.folder.trim();
                    let raw = if !sp_trimmed.is_empty()
                        && is_managed_worktree_folder(sp_trimmed, &settings)
                    {
                        sp_trimmed.to_string()
                    } else {
                        cur_panes
                            .iter()
                            .find_map(|p| {
                                p.terminal
                                    .as_deref()
                                    .and_then(|addr| tab_snap.terminals.get(addr))
                                    .map(|t| t.cwd.trim())
                                    .filter(|s| !s.is_empty())
                                    .map(str::to_string)
                            })
                            .or_else(|| {
                                cur_panes.iter().find_map(|p| {
                                    let c = p.cwd.trim();
                                    (!c.is_empty()).then(|| c.to_string())
                                })
                            })
                            .or_else(|| {
                                existing_sess_pre
                                    .and_then(|s| s.snapshot())
                                    .map(|sn| sn.cwd.trim())
                                    .filter(|s| !s.is_empty())
                                    .map(str::to_string)
                            })
                            .unwrap_or_else(|| sp_trimmed.to_string())
                    };
                    if raw.is_empty() {
                        String::new()
                    } else {
                        let norm_raw = normalize_folder(&raw);
                        let canon_raw =
                            canonical_folder_key(&raw).unwrap_or_else(|| norm_raw.clone());
                        let gi = git_cache
                            .get(&format!("local::{}", canon_raw))
                            .or_else(|| git_cache.get(&format!("local::{}", norm_raw)))
                            .or_else(|| git_cache.get(&format!("local::{}", raw)));
                        resolve_session_workspace_root(&raw, gi)
                    }
                };
                let child_sig = child_signals_by_tab
                    .get(&tab.id)
                    .cloned()
                    .unwrap_or_default();

                // A reattach can have moved the terminal out of the tab after `tab_snap` was read.
                let panes_now = core_client.snapshot().await;
                let labelled = labelled_conversation(
                    &cur_panes,
                    &tab_snap.terminals,
                    live_sum.best_agent.as_deref(),
                )
                .filter(|c| {
                    panes_now.panes.iter().any(|p| {
                        p.tab == tab.id && p.terminal.as_deref() == Some(c.terminal.as_str())
                    })
                });

                // Without its agent's terminal the tab has no title of its own to offer.
                let keeps_lost_title = row_is_lost
                    || cur_panes.iter().any(|p| {
                        let addr = p.terminal.as_ref();
                        addr.is_some_and(|a| !tab_snap.terminals.contains_key(a))
                    });
                let compute_raw_desired_title =
                    |base_state: &SessionAggregate,
                     is_new: bool,
                     clear_jsonl_title: bool,
                     recovered_snapshot: Option<&SessionSnapshot>| {
                        if !cur_tab_name.is_empty()
                            && (is_new || cur_tab_name != base_state.last_seen_tab_name())
                            && !is_auto_tab_placeholder(&cur_tab_name, &sp.name)
                        {
                            Some((cur_tab_name.clone(), "manual".to_string()))
                        } else if !is_new
                            && (base_state.title_source() == "manual" || keeps_lost_title)
                        {
                            None
                        } else {
                            let is_agy = live_sum.best_agent.as_deref() == Some("agy")
                                || base_state
                                    .snapshot()
                                    .or(recovered_snapshot)
                                    .is_some_and(|s| s.agent == "agy");
                            let effective_unloaded = if has_live_term_tab {
                                false
                            } else {
                                base_state.is_dormant() || dormant_pane.is_some()
                            };
                            let snap_title = if effective_unloaded {
                                base_state
                                    .snapshot()
                                    .or(recovered_snapshot)
                                    .map(|s| s.title.trim())
                                    .filter(|s| {
                                        !s.is_empty() && !is_auto_tab_placeholder(s, &sp.name)
                                    })
                            } else {
                                None
                            };
                            let non_placeholder_tab = (!cur_tab_name.is_empty()
                                && !is_auto_tab_placeholder(&cur_tab_name, &sp.name))
                            .then_some(&cur_tab_name);
                            let fallback = if let Some(st_t) = snap_title {
                                st_t.to_string()
                            } else if !first_msg_title.is_empty() {
                                first_msg_title.clone()
                            } else if let Some(tn) = non_placeholder_tab {
                                tn.clone()
                            } else if !sp.name.is_empty() && sp.name != "No project" {
                                sp.name.clone()
                            } else {
                                format!("Session {}", tab.index)
                            };
                            let eff_jsonl = if clear_jsonl_title {
                                ""
                            } else {
                                base_state.jsonl_title()
                            };
                            let chosen = if is_agy {
                                if !eff_jsonl.is_empty() {
                                    eff_jsonl.to_string()
                                } else if !live_pane_title.is_empty() {
                                    live_pane_title.clone()
                                } else {
                                    fallback
                                }
                            } else if !live_pane_title.is_empty() {
                                live_pane_title.clone()
                            } else if !eff_jsonl.is_empty() {
                                eff_jsonl.to_string()
                            } else {
                                fallback
                            };
                            Some((chosen, "auto".to_string()))
                        }
                    };

                let build_runtime_tick_event =
                    |base_state: &SessionAggregate,
                     is_new: bool,
                     debounced_override: Option<&Option<(String, String)>>| {
                        let clear_jsonl_title = should_clear_jsonl_title(
                            base_state,
                            is_new,
                            dormant_pane.is_some(),
                            has_live_term_tab,
                            &live_sum,
                            &cur_panes,
                            &tab_snap.terminals,
                        );

                        let recovered_snapshot = if !has_live_term_tab
                            && base_state.snapshot().is_none()
                        {
                            dormant_pane.and_then(|dp| {
                                parse_dormant_pane_snapshot(
                                    &tab.id,
                                    dp.props.as_ref(),
                                    &sp.folder,
                                    base_state.title(),
                                    now,
                                )
                            })
                        } else {
                            None
                        };

                        let desired_title = match debounced_override {
                            Some(over) => over.clone(),
                            None => compute_raw_desired_title(
                                base_state,
                                is_new,
                                clear_jsonl_title,
                                recovered_snapshot.as_ref(),
                            ),
                        };

                        let last_seen_opt =
                            if is_new || cur_tab_name != base_state.last_seen_tab_name() {
                                Some(cur_tab_name.clone())
                            } else {
                                None
                            };

                        let clear_live_claim =
                            base_state.live_agent().is_some_and(|old_ag| {
                                live_sum
                                    .best_agent
                                    .as_deref()
                                    .is_some_and(|new_ag| !new_ag.is_empty() && new_ag != old_ag)
                            }) && !(row_is_lost && live_sum.best_agent.as_deref() == Some("shell"))
                                || restarted_agent;

                        let workspace_folder_opt = if !resolved_workspace_folder.is_empty() {
                            (resolved_workspace_folder != base_state.workspace_folder())
                                .then(|| resolved_workspace_folder.clone())
                        } else {
                            recovered_snapshot
                                .as_ref()
                                .map(|s| s.cwd.trim().to_string())
                                .filter(|c| !c.is_empty() && c != base_state.workspace_folder())
                        };

                        SessionEvent::RuntimeTick(Box::new(RuntimeTickInput {
                            space_id: sp.id.clone(),
                            workspace_folder: workspace_folder_opt,
                            tab_active: tab.active,
                            live_activity: if is_new {
                                None
                            } else {
                                Some(live_sum.activity.clone())
                            },
                            has_working_pane: live_sum.has_working_pane,
                            max_turn: live_sum.max_turn,
                            turn_started,
                            has_live_term: has_live_term_tab,
                            has_dormant_pane: dormant_pane.is_some(),
                            has_keep_dormant,
                            all_panes_detached,
                            recovered_snapshot,
                            desired_title,
                            last_seen_tab_name: last_seen_opt,
                            clear_jsonl_title,
                            // A shell in place of a lost agent does not end its conversation.
                            last_known_agent: live_sum
                                .best_agent
                                .clone()
                                .filter(|a| !row_is_lost || a != "shell"),
                            live_claim: labelled.as_ref().map(|c| c.claim_for(base_state)),
                            clear_live_claim,
                            has_active_children: child_sig.has_active_children,
                            terminals_ready: snap_ready,
                            has_working_children: child_sig.has_working_children,
                            has_attention_children: child_sig.has_attention_children,
                            has_new_unsettled_child: child_sig.has_new_unsettled_child,
                            child_failed: child_sig.child_failed,
                            ratcheted_child_baseline: child_sig.ratcheted_baseline.clone(),
                        }))
                    };

                // Compute 600ms auto-title settle debounce & run pure pre-eval for existing tabs
                // to avoid locking SQLite + opening BEGIN IMMEDIATE transactions on no-op ticks.
                let mut pre_debounced_override: Option<Option<(String, String)>> = None;
                let mut skip_transition_sess: Option<SessionAggregate> = None;
                if let Some(existing_sess) = cur_sessions.get(&tab.id) {
                    let pre_base = existing_sess;
                    let (clear_jl, raw_title_opt) = {
                        let clear_jl = should_clear_jsonl_title(
                            pre_base,
                            false,
                            dormant_pane.is_some(),
                            has_live_term_tab,
                            &live_sum,
                            &cur_panes,
                            &tab_snap.terminals,
                        );
                        let rec_snap = if !has_live_term_tab && pre_base.snapshot().is_none() {
                            dormant_pane.and_then(|dp| {
                                parse_dormant_pane_snapshot(
                                    &tab.id,
                                    dp.props.as_ref(),
                                    &sp.folder,
                                    pre_base.title(),
                                    now,
                                )
                            })
                        } else {
                            None
                        };
                        (
                            clear_jl,
                            compute_raw_desired_title(pre_base, false, clear_jl, rec_snap.as_ref()),
                        )
                    };
                    let debounced = match raw_title_opt {
                        Some((chosen, src))
                            if src == "auto"
                                && !clear_jl
                                && !existing_sess.title().is_empty()
                                && !is_auto_tab_placeholder(existing_sess.title(), &sp.name)
                                && chosen != existing_sess.title() =>
                        {
                            let entry = state
                                .pending_auto_title_by_tab
                                .entry(tab.id.clone())
                                .or_insert_with(|| (chosen.clone(), now));
                            if entry.0 != chosen {
                                *entry = (chosen, now);
                            }
                            let since_ms = entry.1;
                            if now - since_ms >= AUTO_TITLE_SETTLE_DEBOUNCE_MS {
                                let settled_chosen = entry.0.clone();
                                state.pending_auto_title_by_tab.remove(&tab.id);
                                Some((settled_chosen, "auto".to_string()))
                            } else {
                                let due = since_ms + AUTO_TITLE_SETTLE_DEBOUNCE_MS;
                                title_settle_due_at = Some(
                                    title_settle_due_at.map(|c| c.min(due)).unwrap_or(due),
                                );
                                None
                            }
                        }
                        other => {
                            state.pending_auto_title_by_tab.remove(&tab.id);
                            other
                        }
                    };
                    let pre_ev = build_runtime_tick_event(pre_base, false, Some(&debounced));
                    if let Ok(pre_out) = apply_event(pre_base, pre_ev, &tctx)
                        && !pre_out.changed {
                            skip_transition_sess = Some(existing_sess.clone());
                        }
                    pre_debounced_override = Some(debounced);
                } else {
                    state.pending_auto_title_by_tab.remove(&tab.id);
                }

                let (post_sess, post_was_created, post_did_finish) =
                    if let Some(sess) = skip_transition_sess {
                        (Some(sess), false, false)
                    } else {
                        let mut was_created = false;
                        let debounced_ref = pre_debounced_override.as_ref();
                        let tab_id_str = tab.id.clone();
                        let sp_id_str = sp.id.clone();
                        let best_agent_opt = live_sum
                            .best_agent
                            .clone()
                            .filter(|s| !s.is_empty() && s != "shell");
                        let tx_res = coordinator
                            .apply_locked(
                                &_tab_guard,
                                &tab.id,
                                MutationPolicy::UpsertIfNotDeleted,
                                &tctx,
                                |opt| {
                                    let is_new = opt.is_none();
                                    was_created = is_new;
                                    let base_state = match opt {
                                        Some(st) => st.clone(),
                                        None => SessionAggregate::new_from_live(
                                            &tab_id_str,
                                            &sp_id_str,
                                            now,
                                            tab.changed_at.unwrap_or(now),
                                            live_sum.activity.clone(),
                                            live_sum.max_turn,
                                            tab.active,
                                            best_agent_opt,
                                        ),
                                    };
                                    let ev = build_runtime_tick_event(
                                        &base_state,
                                        is_new,
                                        if is_new { None } else { debounced_ref },
                                    );
                                    Ok((Some(base_state), ev))
                                },
                            )
                            .await;

                        match tx_res {
                            Ok(applied) => {
                                let did_finish = applied
                                    .effects
                                    .contains(&SessionEffect::FinishedWorking);
                                if applied.seq.is_some() {
                                    sessions_written += 1;
                                    state
                                        .last_live_views
                                        .insert(tab.id.clone(), applied.view);
                                }
                                (Some(applied.aggregate), was_created, did_finish)
                            }
                            Err(StoreMutationError::Domain(DomainError::SessionDeleted)) => {
                                cur_sessions.remove(&tab.id);
                                state.last_live_views.remove(&tab.id);
                                (None, false, false)
                            }
                            Err(e) => {
                                tracing::warn!(error = %e, tab_id = %tab.id, "reconcile session transition failed");
                                (None, false, false)
                            }
                        }
                    };

                if let Some(sess) = post_sess {
                    state.turn_obs_by_term.extend(turn_obs);
                    if post_did_finish {
                        finished_tabs.push((tab.id.clone(), sp.folder.clone()));
                    }
                    if matches!(live_sum.best_agent.as_deref(), None | Some("shell")) {
                        state.live_claim_checked_at.remove(&tab.id);
                    }
                    let probe_best_agent = live_sum.best_agent.as_deref().or_else(|| {
                        (sess.is_dormant()
                            && sess.snapshot().is_some_and(|s| {
                                s.agent == "agy"
                                    && s.pending_transcript_id
                                        .as_deref()
                                        .map(str::trim)
                                        .is_some_and(|p| !p.is_empty())
                            }))
                        .then_some("agy")
                    });
                    if let Some(due) = enqueue_tab_probes(
                        &tab.id,
                        &cur_panes,
                        &tab_snap.terminals,
                        &sp.folder,
                        (!post_was_created).then_some(&sess),
                        if post_was_created {
                            None
                        } else {
                            sess.snapshot()
                        },
                        sess.title_source(),
                        &live_pane_title,
                        probe_best_agent,
                        &live_sum.status,
                        live_sum.max_turn,
                        sess.created_at(),
                        sess.agent_started_at_ms(),
                        &snap,
                        &cur_sessions,
                        &mut claimed_cache,
                        if post_was_created {
                            0
                        } else {
                            sess.jsonl_title_checked_at()
                        },
                        if post_was_created {
                            0
                        } else {
                            sess.session_discovery_checked_at()
                        },
                        !sess.is_dormant() && !cur_panes.is_empty(),
                        now,
                        state,
                        &mut pending_enrich,
                    ) {
                        live_claim_due_at =
                            Some(live_claim_due_at.map(|c| c.min(due)).unwrap_or(due));
                    }
                    cur_sessions.insert(sess.id().to_string(), sess);
                }
            }
        }

        state
            .pending_auto_title_by_tab
            .retain(|tid, _| active_tab_ids.contains(tid));

        if snap.connected && !deleted_tabs.is_empty() {
            let _ = store.prune_deleted_tabs_with_grace(&active_tab_ids, state.tombstone_prune_grace_ms);
        }

        let mut closed_worktree_candidates: Vec<ClosedWorktreeCandidate> = Vec::new();
        // F-09: a tab missing from the layout that listed it was closed, so its session goes, but only
        // when doc_version > 0. A tab of an earlier layout was not closed: its session is archived.
        if let Some(survey) = &earlier_layout {
            let missing: Vec<(String, bool)> = cur_sessions
                .iter()
                .filter(|(tid, sess)| !sess.is_archived() && !active_tab_ids.contains(*tid))
                .map(|(tid, _)| (tid.clone(), survey.earlier.contains(tid)))
                .filter(|(_, lost)| *lost || snap.doc_version.unwrap_or(0) > 0)
                .collect();
            state
                .first_missing_at_by_tab
                .retain(|tid, _| missing.iter().any(|(m, _)| m == tid));
            for (tid, lost) in missing {
                let Some(guard) = tab_locks.try_lock(&tid) else {
                    continue;
                };
                let first_at = *state.first_missing_at_by_tab.entry(tid.clone()).or_insert(now);
                if now - first_at >= 5_000 {
                    let current = core_client.snapshot().await;
                    // `lost` was found out for the layout of `snap`.
                    let Some(closed_in) = current.doc_revision().filter(|doc| {
                        current.connected
                            && doc.core_id == snap.core_id.as_deref()
                            && Some(doc.version) >= snap.doc_version
                            && !current.lists_tab(&tid)
                    }) else {
                        continue;
                    };
                    if lost {
                        // herdr-app lists a tab again while its terminal runs.
                        let runs = cur_sessions
                            .get(&tid)
                            .is_some_and(|s| session_still_runs(&current, &tid, s.created_at()));
                        if runs || !current.terminals_loaded {
                            continue;
                        }
                        match archive_lost_session_locked(&guard, coordinator, closed_in).await {
                            Ok(archived) => {
                                sessions_written += 1;
                                cur_sessions.remove(&tid);
                                if let Some(sess) = archived {
                                    cur_sessions.insert(sess.id().to_string(), sess);
                                }
                                state.first_missing_at_by_tab.remove(&tid);
                                state.last_live_views.remove(&tid);
                            }
                            Err(error) => {
                                tracing::warn!(%error, tab = %tid, "could not archive a session");
                            }
                        }
                        continue;
                    }
                    let orphan_folder = store
                        .get_session(&tid)
                        .ok()
                        .flatten()
                        .map(|(sess, _)| sess)
                        .or_else(|| cur_sessions.get(&tid).cloned())
                        .map(|sess| {
                            let wf = sess.workspace_folder().trim();
                            if !wf.is_empty() {
                                wf.to_string()
                            } else {
                                sess.snapshot()
                                    .map(|s| s.cwd.trim().to_string())
                                    .unwrap_or_default()
                            }
                        })
                        .unwrap_or_default();
                    if let Ok(ev_opt) = coordinator.delete_closed_session_locked(&guard, &tid, closed_in).await {
                        if ev_opt.is_some() {
                            sessions_written += 1;
                            if !orphan_folder.is_empty() {
                                closed_worktree_candidates.push(ClosedWorktreeCandidate {
                                    tab_id: tid.clone(),
                                    folder: orphan_folder,
                                });
                            }
                        }
                        cur_sessions.remove(&tid);
                        state.first_missing_at_by_tab.remove(&tid);
                        state.last_live_views.remove(&tid);
                    }
                } else {
                    let due = first_at + 5_000;
                    missing_prune_due_at =
                        Some(missing_prune_due_at.map(|c| c.min(due)).unwrap_or(due));
                }
            }
        } else {
            state.first_missing_at_by_tab.clear();
        }

        // Level-triggered conservative self-heal & placement label drift reconciliation
        if snap.connected && snap.doc_loaded
            && let Some(pr) = &doc_proj {
                // 1. Relabel drifted herdr.space / herdr.tab / herdr.seen BEFORE deleting any stubs
                //    (never overwrite human-readable `where` presentation labels).
                for (term_addr, binding) in &pr.terminal_bindings {
                    let Some(term) = snap.terminals.get(term_addr) else {
                        continue;
                    };
                    if term.term_state == "finished" {
                        continue;
                    }
                    let require_present = core_client
                        .terminal_needs_placement_label(snap.core_id.as_deref(), term_addr);
                    if let Some(patch) = crate::domain::doc_canonical::compute_placement_label_patch(
                        &term.labels,
                        &binding.space_id,
                        &binding.tab_id,
                        require_present,
                    ) {
                        match core_client
                            .label_terminal_for_core(term_addr, patch, snap.core_id.as_deref())
                            .await
                        {
                            Ok(()) => {
                                if require_present {
                                    core_client.clear_terminal_needs_placement_label(
                                        snap.core_id.as_deref(),
                                        term_addr,
                                    );
                                }
                            }
                            Err(err) => {
                                tracing::debug!(
                                    terminal = %term_addr,
                                    %err,
                                    "placement label drift reconcile skipped"
                                );
                            }
                        }
                    } else if require_present {
                        core_client
                            .clear_terminal_needs_placement_label(snap.core_id.as_deref(), term_addr);
                    }
                }
                // 2. Run one conservative self-heal CAS pass if the raw document contains repairable duplicates.
                if pr.needs_self_heal {
                    match core_client
                        .update_herdr_app_doc(|existed, val| {
                            if !existed {
                                return Ok((
                                    crate::domain::doc_canonical::CanonicalizeReport::default(),
                                    false,
                                ));
                            }
                            let rep = crate::domain::doc_canonical::canonicalize_herdr_app_doc(val);
                            let changed = rep.changed;
                            Ok((rep, changed))
                        })
                        .await
                    {
                        Ok(rep) if rep.changed => {
                            tracing::info!(
                                removed_stubs = rep.removed_stub_tabs.len(),
                                pruned_spaces = rep.pruned_space_ids.len(),
                                merged_spaces = rep.merged_space_ids.len(),
                                "self-healed duplicate herdr-app doc entries"
                            );
                        }
                        Ok(_) => {}
                        Err(err) => {
                            tracing::warn!(%err, "self-heal CAS for duplicate herdr-app doc failed");
                        }
                    }
                }
            }

        // Prune in-memory reconciler maps
        state
            .tab_enrich_checked_at
            .retain(|k, _| active_tab_ids.contains(k));
        state
            .last_probed_raw_sid_by_tab
            .retain(|k, _| active_tab_ids.contains(k));
        state
            .pending_sid_first_seen_by_tab
            .retain(|k, _| active_tab_ids.contains(k));
        state
            .live_claim_checked_at
            .retain(|k, _| active_tab_ids.contains(k));
        state
            .agy_meta_cache
            .retain(|_, (ts, _)| now - *ts < 300_000);
        state
            .session_probe_cache
            .retain(|(tid, _, _), (ts, _)| active_tab_ids.contains(tid) && now - *ts < 300_000);

        // Execute deduplicated blocking title & live-claim probes off Tokio worker threads
        let mut did_enrich_io = false;
        if !pending_enrich.is_empty() {
            #[derive(Clone, Debug, Default)]
            struct ProbeOutcome {
                title: String,
                discovered: Option<(String, String, String, String, String)>,
                agy_sid: Option<String>,
                agy_resolution: Option<AgyConversationResolution>,
            }
            let mut uniq_probes: BTreeSet<TitleProbeKey> = BTreeSet::new();
            let mut probe_results: HashMap<TitleProbeKey, ProbeOutcome> = HashMap::new();
            for task in &pending_enrich {
                if let TitleProbeKey::Agy {
                    cwd,
                    sid,
                    space_folder,
                    filter: None,
                } = &task.key
                    && !sid.is_empty()
                        && let Some((ts, title)) = state.agy_meta_cache.get(&(
                            cwd.clone(),
                            sid.clone(),
                            space_folder.clone(),
                        )) {
                            let ttl = if title.is_empty() { 1_500 } else { 15_000 };
                            if now - *ts < ttl {
                                probe_results.insert(
                                    task.key.clone(),
                                    ProbeOutcome {
                                        title: title.clone(),
                                        discovered: None,
                                        agy_sid: Some(sid.clone()),
                                        agy_resolution: Some(AgyConversationResolution::Root {
                                            conversation_id: sid.clone(),
                                            title: title.clone(),
                                        }),
                                    },
                                );
                                continue;
                            }
                        }
                uniq_probes.insert(task.key.clone());
            }

            if !uniq_probes.is_empty() {
                did_enrich_io = true;
                let probe_futs = uniq_probes.into_iter().map(|key| {
                    let k_out = key.clone();
                    tokio::task::spawn_blocking(move || match key {
                        TitleProbeKey::Agy {
                            cwd,
                            sid,
                            space_folder,
                            filter,
                        } => {
                            let enrich_span = tracing::info_span!(
                                "worker.reconciler.title_enrich",
                                agent = "agy",
                                found_title = tracing::field::Empty
                            );
                            let _g = enrich_span.enter();
                            let (res, meta_opt) =
                                probe_agy_conversation(&cwd, &sid, filter.as_ref());
                            let clean = meta_opt
                                .as_ref()
                                .map(|meta| {
                                    clean_harness_title(&meta.title, &cwd, &space_folder)
                                })
                                .unwrap_or_default();
                            let agy_sid = meta_opt
                                .map(|m| m.session_id)
                                .filter(|s| !s.trim().is_empty());
                            enrich_span.record("found_title", !clean.is_empty());
                            (
                                k_out,
                                ProbeOutcome {
                                    title: clean,
                                    discovered: None,
                                    agy_sid,
                                    agy_resolution: Some(res),
                                },
                            )
                        }
                        TitleProbeKey::JsonlFile {
                            ag_kind,
                            file,
                            cwd,
                            space_folder,
                        } => {
                            let enrich_span = tracing::info_span!(
                                "worker.reconciler.title_enrich",
                                agent = %ag_kind,
                                found_title = tracing::field::Empty
                            );
                            let _g = enrich_span.enter();
                            let raw_title = read_session_jsonl_title(&ag_kind, &file);
                            let clean = clean_harness_title(&raw_title, &cwd, &space_folder);
                            enrich_span.record("found_title", !clean.is_empty());
                            (
                                k_out,
                                ProbeOutcome {
                                    title: clean,
                                    discovered: None,
                                    agy_sid: None,
                                    agy_resolution: None,
                                },
                            )
                        }
                        TitleProbeKey::DiscoverAndJsonl {
                            tab_id,
                            ag_kind,
                            cwd,
                            space_folder,
                            filter,
                        } => {
                            let enrich_span = tracing::info_span!(
                                "worker.reconciler.title_enrich",
                                agent = %ag_kind,
                                found_title = tracing::field::Empty
                            );
                            let _g = enrich_span.enter();
                            let disc = discover_session_filtered(&ag_kind, &cwd, Some(&filter));
                            let clean = if !disc.session_file.is_empty() {
                                let raw_title =
                                    read_session_jsonl_title(&ag_kind, &disc.session_file);
                                clean_harness_title(&raw_title, &cwd, &space_folder)
                            } else {
                                String::new()
                            };
                            enrich_span.record("found_title", !clean.is_empty());
                            (
                                k_out,
                                ProbeOutcome {
                                    title: clean,
                                    discovered: Some((
                                        tab_id,
                                        ag_kind,
                                        cwd,
                                        disc.session_id,
                                        disc.session_file,
                                    )),
                                    agy_sid: None,
                                    agy_resolution: None,
                                },
                            )
                        }
                    })
                });

                for (key, outcome) in join_all(probe_futs).await.into_iter().flatten() {
                    if let TitleProbeKey::Agy {
                        ref cwd,
                        ref space_folder,
                        ..
                    } = key
                        && outcome
                            .agy_resolution
                            .as_ref()
                            .is_some_and(|r| r.resolved_root().is_some())
                            && let Some(ref root_id) = outcome.agy_sid {
                                state.agy_meta_cache.insert(
                                    (cwd.clone(), root_id.clone(), space_folder.clone()),
                                    (now, outcome.title.clone()),
                                );
                            }
                    if let Some((ref tid, ref ag, ref dcwd, _, ref sfile)) = outcome.discovered {
                        state
                            .session_probe_cache
                            .insert((tid.clone(), ag.clone(), dcwd.clone()), (now, sfile.clone()));
                    }
                    probe_results.insert(key, outcome);
                }
            }

            // Normalize tab_enrich_checked_at to the canonical root ID and preserve prev_sid across
            // UnresolvedSubagent / NotFound (rewinding 1.5s when switching from an existing root).
            for t in &pending_enrich {
                if t.ag_kind != "agy" {
                    continue;
                }
                if let Some(res) = probe_results
                    .get(&t.key)
                    .and_then(|o| o.agy_resolution.as_ref())
                {
                    match res {
                        AgyConversationResolution::Root { conversation_id, .. }
                        | AgyConversationResolution::SubagentOfRoot {
                            root_id: conversation_id,
                            ..
                        } => {
                            state.pending_sid_first_seen_by_tab.remove(&t.tab_id);
                            if t.want_title || t.want_agy_sync {
                                state
                                    .tab_enrich_checked_at
                                    .insert(t.tab_id.clone(), (now, conversation_id.clone()));
                            }
                        }
                        AgyConversationResolution::UnresolvedSubagent => {
                            if t.want_title || t.want_agy_sync {
                                state
                                    .tab_enrich_checked_at
                                    .insert(t.tab_id.clone(), (now, t.prev_sid.clone()));
                            }
                        }
                        AgyConversationResolution::NotFound => {
                            if t.pending_fast_retry {
                                if t.want_title || t.want_agy_sync {
                                    state
                                        .tab_enrich_checked_at
                                        .insert(t.tab_id.clone(), (now - 13_500, t.prev_sid.clone()));
                                    let due = now + 1_500;
                                    live_claim_due_at =
                                        Some(live_claim_due_at.map(|c| c.min(due)).unwrap_or(due));
                                }
                            } else if !t.pending_label_sid.is_empty() {
                                if t.want_title || t.want_agy_sync {
                                    state
                                        .tab_enrich_checked_at
                                        .insert(t.tab_id.clone(), (now, t.prev_sid.clone()));
                                }
                            } else if t.want_title || t.want_agy_sync {
                                let ts = if t.had_prev_sid { now - 13_500 } else { now };
                                state
                                    .tab_enrich_checked_at
                                    .insert(t.tab_id.clone(), (ts, t.prev_sid.clone()));
                            }
                        }
                    }
                }
            }

            let eval_task_needs = |t: &PendingEnrichTask, o: &ProbeOutcome| {
                let agy_root = o
                    .agy_resolution
                    .as_ref()
                    .and_then(|r| r.resolved_root().map(|(cid, _)| cid));
                let allow_clear = match o.agy_resolution.as_ref() {
                    Some(AgyConversationResolution::Root { conversation_id, .. })
                    | Some(AgyConversationResolution::SubagentOfRoot {
                        root_id: conversation_id,
                        ..
                    }) => t.clear_stale_on_empty && conversation_id != &t.prev_sid,
                    Some(AgyConversationResolution::UnresolvedSubagent) => false,
                    Some(AgyConversationResolution::NotFound) => {
                        t.clear_stale_on_empty && !t.had_prev_sid
                    }
                    None => t.clear_stale_on_empty,
                };
                let need_title = t.want_title && (!o.title.is_empty() || allow_clear);
                let disc_sid = o
                    .discovered
                    .as_ref()
                    .map(|d| d.3.as_str())
                    .or(o.agy_sid.as_deref())
                    .unwrap_or("");
                let disc_file = o.discovered.as_ref().map(|d| d.4.as_str()).unwrap_or("");
                // The label names the conversation; a search by folder can find another one.
                let is_other = t.ag_kind != "agy"
                    && !t.raw_label_sid.is_empty()
                    && t.raw_label_sid != disc_sid;
                let need_claim = (t.want_live_claim
                    && !is_other
                    && (!disc_sid.is_empty() || !disc_file.is_empty()))
                    || (t.ag_kind == "agy"
                        && agy_root.is_some_and(|root_id| {
                            !t.cur_live_agent_ok || t.cur_live_sid.as_deref() != Some(root_id)
                        }));
                let need_heal_agy_labels = t.ag_kind == "agy"
                    && t.lead_term_addr.is_some()
                    && match o.agy_resolution.as_ref() {
                        Some(AgyConversationResolution::Root { conversation_id, .. })
                        | Some(AgyConversationResolution::SubagentOfRoot {
                            root_id: conversation_id,
                            ..
                        }) => {
                            t.has_stale_agy_sfile
                                || !t.pending_label_sid.is_empty()
                                || (!t.raw_label_sid.is_empty()
                                    && t.raw_label_sid != *conversation_id)
                        }
                        Some(AgyConversationResolution::UnresolvedSubagent) => {
                            t.has_stale_agy_sfile || !t.pending_label_sid.is_empty()
                        }
                        Some(AgyConversationResolution::NotFound) => {
                            !t.pending_label_sid.is_empty()
                                && t.pending_label_sid == t.raw_label_sid
                        }
                        None => false,
                    };
                let need_dormant_snap_update = t.ag_kind == "agy"
                    && t.lead_term_addr.is_none()
                    && !t.pending_label_sid.is_empty()
                    && match o.agy_resolution.as_ref() {
                        Some(AgyConversationResolution::Root { .. })
                        | Some(AgyConversationResolution::SubagentOfRoot { .. })
                        | Some(AgyConversationResolution::UnresolvedSubagent) => true,
                        Some(AgyConversationResolution::NotFound) => {
                            t.pending_label_sid == t.prev_sid
                        }
                        None => false,
                    };
                (
                    need_title,
                    need_claim,
                    need_heal_agy_labels,
                    need_dormant_snap_update,
                )
            };

            let has_updates = pending_enrich.iter().any(|t| {
                probe_results.get(&t.key).is_some_and(|o| {
                    let (need_title, need_claim, need_heal, need_dormant) =
                        eval_task_needs(t, o);
                    need_title || need_claim || need_heal || need_dormant
                })
            });
            if has_updates {
                let fresh_snap = core_client.snapshot().await;
                let fresh_proj = fresh_snap
                    .raw_doc
                    .as_deref()
                    .map(crate::domain::doc_canonical::project_runtime_doc);
                let mut fresh_panes_by_tab: HashMap<&str, Vec<&CorePane>> = HashMap::new();
                for p in &fresh_snap.panes {
                    if fresh_proj
                        .as_ref()
                        .is_some_and(|pr| pr.redundant_adopt_pane_ids.contains(&p.pane))
                    {
                        continue;
                    }
                    fresh_panes_by_tab
                        .entry(p.tab.as_str())
                        .or_default()
                        .push(p);
                }

                for task in pending_enrich {
                    let Some(outcome) = probe_results.get(&task.key) else {
                        continue;
                    };
                    let clean = &outcome.title;
                    let (disc_sid, disc_file) = if let Some(ref d) = outcome.discovered {
                        (d.3.as_str(), d.4.as_str())
                    } else if let Some(ref asid) = outcome.agy_sid {
                        (asid.as_str(), "")
                    } else {
                        ("", "")
                    };
                    let (need_title, need_claim, need_heal_agy_labels, need_dormant_snap_update) =
                        eval_task_needs(&task, outcome);
                    if !need_title
                        && !need_claim
                        && !need_heal_agy_labels
                        && !need_dormant_snap_update
                    {
                        continue;
                    }
                    let Some(tab_guard) = tab_locks.try_lock(&task.tab_id) else {
                        continue;
                    };
                    // The probe describes the terminal it started from, which can have left the tab.
                    if let Some(addr) = &task.lead_term_addr
                        && !core_client.snapshot().await.panes.iter().any(|p| {
                            p.tab == task.tab_id && p.terminal.as_deref() == Some(addr.as_str())
                        })
                    {
                        continue;
                    }
                    if need_title || need_claim || need_dormant_snap_update {
                        let discovered_at = matches!(task.key, TitleProbeKey::DiscoverAndJsonl { .. })
                            .then_some(now);
                        if let Ok(Some((mut cur_sess, _))) = store.get_session(&task.tab_id) {
                            let sp_info = fresh_proj
                                .as_ref()
                                .and_then(|pr| pr.tab_to_space_idx.get(&task.tab_id))
                                .and_then(|&idx| fresh_snap.spaces.get(idx))
                                .or_else(|| {
                                    fresh_snap
                                        .spaces
                                        .iter()
                                        .find(|s| s.id == cur_sess.space_id())
                                });
                            let sp_folder = sp_info.map(|s| s.folder.as_str()).unwrap_or("");
                            let sp_name = sp_info.map(|s| s.name.as_str()).unwrap_or("");
                            let fresh_tab = sp_info
                                .and_then(|s| s.tabs.iter().find(|t| t.id == cur_sess.id()));
                            let cur_tab_name = fresh_tab.map(|t| t.name.trim()).unwrap_or("");
                            let tpanes = fresh_panes_by_tab
                                .get(task.tab_id.as_str())
                                .map(Vec::as_slice)
                                .unwrap_or(&[]);
                            let live_now =
                                extract_live_pane_title(tpanes, &fresh_snap.terminals, sp_folder);

                            if need_title && cur_sess.title_source() != "manual" {
                                if clean.is_empty() {
                                    if !cur_sess.jsonl_title().is_empty() {
                                        let fallback = if !live_now.is_empty() {
                                            live_now.clone()
                                        } else {
                                            let fm = extract_live_first_message(
                                                tpanes,
                                                &fresh_snap.terminals,
                                                sp_folder,
                                            );
                                            if !fm.is_empty() {
                                                fm
                                            } else if !cur_tab_name.is_empty()
                                                && !is_auto_tab_placeholder(cur_tab_name, sp_name)
                                            {
                                                cur_tab_name.to_string()
                                            } else if !sp_name.is_empty() && sp_name != "No project"
                                            {
                                                sp_name.to_string()
                                            } else if let Some(t) = fresh_tab {
                                                format!("Session {}", t.index)
                                            } else {
                                                "Session".to_string()
                                            }
                                        };
                                        if let Ok(applied) = coordinator
                                            .apply_locked(
                                                &tab_guard,
                                                &task.tab_id,
                                                MutationPolicy::ExistingOnly,
                                                &tctx,
                                                |_| {
                                                    Ok((
                                                        None,
                                                        SessionEvent::EnrichTitle {
                                                            jsonl_title: None,
                                                            clear_jsonl_title: true,
                                                            title: Some(fallback),
                                                            jsonl_title_checked_at: now,
                                                            session_discovery_checked_at: None,
                                                        },
                                                    ))
                                                },
                                            )
                                            .await
                                        {
                                            if applied.seq.is_some() {
                                                sessions_written += 1;
                                                state
                                                    .last_live_views
                                                    .insert(task.tab_id.clone(), applied.view);
                                            }
                                            cur_sess = applied.aggregate;
                                            cur_sessions.insert(
                                                cur_sess.id().to_string(),
                                                cur_sess.clone(),
                                            );
                                        }
                                    }
                                } else {
                                    let want_replace_title = (live_now.is_empty()
                                        || task.ag_kind == "agy")
                                        && cur_sess.title() != *clean;
                                    if (want_replace_title || cur_sess.jsonl_title() != *clean)
                                        && let Ok(applied) = coordinator
                                            .apply_locked(
                                                &tab_guard,
                                                &task.tab_id,
                                                MutationPolicy::ExistingOnly,
                                                &tctx,
                                                |_| {
                                                    Ok((
                                                        None,
                                                        SessionEvent::EnrichTitle {
                                                            jsonl_title: Some(clean.clone()),
                                                            clear_jsonl_title: false,
                                                            title: want_replace_title
                                                                .then(|| clean.clone()),
                                                            jsonl_title_checked_at: now,
                                                            session_discovery_checked_at:
                                                                discovered_at,
                                                        },
                                                    ))
                                                },
                                            )
                                            .await
                                        {
                                            if applied.seq.is_some() {
                                                sessions_written += 1;
                                                state
                                                    .last_live_views
                                                    .insert(task.tab_id.clone(), applied.view);
                                            }
                                            cur_sess = applied.aggregate;
                                            cur_sessions.insert(
                                                cur_sess.id().to_string(),
                                                cur_sess.clone(),
                                            );
                                        }
                                }
                            }

                            if need_claim && !cur_sess.is_dormant() {
                                let live_best = fresh_tab.and_then(|ft| {
                                    evaluate_tab_live(tpanes, &fresh_snap.terminals, ft, now)
                                        .best_agent
                                });
                                if live_best.as_deref() == Some(task.ag_kind.as_str()) {
                                    let next_sid = (!disc_sid.is_empty())
                                        .then(|| disc_sid.to_string())
                                        .or_else(|| cur_sess.transcript_id().map(str::to_string));
                                    let next_file = if task.ag_kind == "agy" {
                                        None
                                    } else {
                                        (!disc_file.is_empty())
                                            .then(|| disc_file.to_string())
                                            .or_else(|| {
                                                cur_sess.transcript_file().map(str::to_string)
                                            })
                                    };
                                    let next_started =
                                        task.agent_started_at_ms.or(cur_sess.agent_started_at_ms());
                                    let claim_diff = cur_sess.live_agent()
                                        != Some(task.ag_kind.as_str())
                                        || cur_sess.transcript_id() != next_sid.as_deref()
                                        || cur_sess.transcript_file() != next_file.as_deref()
                                        || cur_sess.agent_started_at_ms() != next_started;
                                    if claim_diff
                                        && let Ok(applied) = coordinator
                                            .apply_locked(
                                                &tab_guard,
                                                &task.tab_id,
                                                MutationPolicy::ExistingOnly,
                                                &tctx,
                                                |_| {
                                                    Ok((
                                                        None,
                                                        SessionEvent::SetLiveTranscriptClaim {
                                                            agent: task.ag_kind.clone(),
                                                            transcript_id: next_sid,
                                                            transcript_file: next_file,
                                                            started_at_ms: next_started,
                                                            session_discovery_checked_at:
                                                                discovered_at,
                                                        },
                                                    ))
                                                },
                                            )
                                            .await
                                        {
                                            if applied.seq.is_some() {
                                                sessions_written += 1;
                                                state
                                                    .last_live_views
                                                    .insert(task.tab_id.clone(), applied.view);
                                            }
                                            cur_sess = applied.aggregate;
                                            if cur_sess.transcript_id().is_some() {
                                                state.live_claim_checked_at.remove(&task.tab_id);
                                            }
                                            cur_sessions.insert(
                                                cur_sess.id().to_string(),
                                                cur_sess.clone(),
                                            );
                                        }
                                }
                            }

                            if need_dormant_snap_update && cur_sess.is_dormant() {
                                let resolved_root_id = outcome
                                    .agy_resolution
                                    .as_ref()
                                    .and_then(|r| r.resolved_root().map(|(cid, _)| cid));
                                let clear_or_promote = resolved_root_id.is_some()
                                    || matches!(
                                        outcome.agy_resolution.as_ref(),
                                        Some(AgyConversationResolution::UnresolvedSubagent)
                                    )
                                    || matches!(
                                        outcome.agy_resolution.as_ref(),
                                        Some(AgyConversationResolution::NotFound)
                                    ) && task.pending_label_sid == task.prev_sid;
                                if clear_or_promote
                                    && cur_sess.snapshot().is_some_and(|s| {
                                        s.pending_transcript_id.as_deref().map(str::trim)
                                            == Some(task.pending_label_sid.as_str())
                                    })
                                {
                                    let pending_tid = task.pending_label_sid.clone();
                                    let resolved = resolved_root_id.map(str::to_string);
                                    let title_opt = (!clean.is_empty()).then(|| clean.clone());
                                    if let Ok(applied) = coordinator
                                        .apply_locked(
                                            &tab_guard,
                                            &task.tab_id,
                                            MutationPolicy::ExistingOnly,
                                            &tctx,
                                            |_| {
                                                Ok((
                                                    None,
                                                    SessionEvent::PromoteDormantTranscript {
                                                        pending_transcript_id: pending_tid,
                                                        resolved_root_id: resolved,
                                                        title_if_auto: title_opt,
                                                    },
                                                ))
                                            },
                                        )
                                        .await
                                    {
                                        if applied.seq.is_some() {
                                            sessions_written += 1;
                                            state
                                                .last_live_views
                                                .insert(task.tab_id.clone(), applied.view);
                                        }
                                        cur_sessions.insert(
                                            applied.aggregate.id().to_string(),
                                            applied.aggregate,
                                        );
                                    }
                                }
                            }
                        }
                    }

                    if need_heal_agy_labels
                        && let Some(term_addr) = task.lead_term_addr.as_ref() {
                            let resolved_root_id = outcome
                                .agy_resolution
                                .as_ref()
                                .and_then(|r| r.resolved_root().map(|(cid, _)| cid));
                            let mut patch = BTreeMap::new();
                            if let Some(root_id) = resolved_root_id
                                && (!task.raw_label_sid.is_empty()
                                    || !task.pending_label_sid.is_empty())
                                    && task.raw_label_sid != root_id
                                {
                                    patch.insert("keep.session_id".to_string(), root_id.to_string());
                                }
                            if !task.pending_label_sid.is_empty()
                                && (resolved_root_id.is_some()
                                    || matches!(
                                        outcome.agy_resolution.as_ref(),
                                        Some(AgyConversationResolution::UnresolvedSubagent)
                                    )
                                    || (matches!(
                                        outcome.agy_resolution.as_ref(),
                                        Some(AgyConversationResolution::NotFound)
                                    ) && task.pending_label_sid == task.raw_label_sid))
                            {
                                patch.insert("keep.pending_session_id".to_string(), String::new());
                            }
                            if task.has_stale_agy_sfile {
                                if task
                                    .expected_lead_labels
                                    .get("keep.session_file")
                                    .is_some_and(|v| v.is_some())
                                {
                                    patch.insert("keep.session_file".to_string(), String::new());
                                }
                                if task
                                    .expected_lead_labels
                                    .get("t3.session_file")
                                    .is_some_and(|v| v.is_some())
                                {
                                    patch.insert("t3.session_file".to_string(), String::new());
                                }
                            }
                            if !patch.is_empty()
                                && let Ok(true) = core_client
                                    .update_terminal_labels_if_current(
                                        term_addr,
                                        patch,
                                        &task.expected_lead_labels,
                                        |cur_term, cur_pane| {
                                            detect_terminal_agent_kind(cur_term, cur_pane) == "agy"
                                                && cur_term.term_state != "finished"
                                        },
                                    )
                                    .await
                                {
                                    state.pending_sid_first_seen_by_tab.remove(&task.tab_id);
                                    if let Some(root_id) = resolved_root_id {
                                        state
                                            .last_probed_raw_sid_by_tab
                                            .insert(task.tab_id.clone(), root_id.to_string());
                                    } else if !task.raw_label_sid.is_empty() {
                                        state.last_probed_raw_sid_by_tab.insert(
                                            task.tab_id.clone(),
                                            task.raw_label_sid.clone(),
                                        );
                                    } else {
                                        state.last_probed_raw_sid_by_tab.remove(&task.tab_id);
                                    }
                                }
                        }
                }
            }
        }

        for term in snap.terminals.values() {
            if is_local_child_terminal_for_git_refresh(term) {
                push_refresh_folder(&term.cwd);
            }
        }

        // Hydrate 0-thread persisted local projects that lack git_cache or repo_identity.
        for proj in cur_projects.values() {
            if proj.machine.is_some() {
                continue;
            }
            let norm_f = normalize_folder(&proj.folder);
            let canon_f = canonical_folder_key(&proj.folder).unwrap_or_else(|| norm_f.clone());
            let gi = git_cache
                .get(&format!("local::{}", canon_f))
                .or_else(|| git_cache.get(&format!("local::{}", norm_f)))
                .or_else(|| git_cache.get(&format!("local::{}", proj.folder)));
            let needs_git = gi.is_none_or(|g| g.is_git && g.repo_identity.as_deref().unwrap_or("").is_empty());
            if needs_git {
                push_refresh_folder(&proj.folder);
            }
        }

        // Throttled git/PR sweep + immediate forced git refresh for finished_tabs
        let sweep_interval_ms = 15_000_i64.min(poll_secs * 1000);
        let sweep_due = force_git || (now - state.last_git_sweep_at >= sweep_interval_ms);
        let finished_folders: BTreeSet<String> = finished_tabs
            .iter()
            .map(|(_, f)| f.trim().to_string())
            .filter(|f| !f.is_empty())
            .collect();
        let mut did_git_pr_io = false;

        if sweep_due && !folders_to_refresh.is_empty() {
            did_git_pr_io = true;
            let mut total_gc = 0usize;
            let mut total_pc = 0usize;
            if !force_git && !finished_folders.is_empty() {
                let fg_results =
                    join_all(finished_folders.iter().map(|f| {
                        git_pr.refresh_git_info_detailed(store, events, core_id, f, true)
                    }))
                    .await;
                for entry in fg_results.into_iter().flatten() {
                    if entry.1 {
                        total_gc += 1;
                    }
                }
            }
            let res = git_pr
                .refresh_folders_detailed(
                    store,
                    events,
                    core_id,
                    folders_to_refresh,
                    force_git,
                    poll_secs,
                )
                .await;
            total_gc += res.git_changed;
            total_pc += res.pr_changed;
            state.last_git_sweep_at = now_ms();
            if total_gc > 0 || total_pc > 0 {
                let _ = events.send(DomainEvent::GitPrUpdated {
                    core_id: core_id.to_string(),
                    git_count: total_gc,
                    pr_count: total_pc,
                });
            }
        } else {
            let mut total_gc = 0usize;
            let mut total_pc = 0usize;
            if !finished_folders.is_empty() {
                did_git_pr_io = true;
                let fg_results =
                    join_all(finished_folders.iter().map(|f| {
                        git_pr.refresh_git_info_detailed(store, events, core_id, f, true)
                    }))
                    .await;
                let mut pr_pairs: BTreeMap<(String, String), Option<String>> = BTreeMap::new();
                for entry in fg_results.into_iter().flatten() {
                    let (gi, changed) = entry;
                    if changed {
                        total_gc += 1;
                    }
                    if gi.is_git
                        && let Some(ref br) = gi.branch
                            && !br.is_empty() && br != "main" && br != "master" {
                                pr_pairs.insert((gi.root, br.clone()), gi.common_dir);
                            }
                }
                if !pr_pairs.is_empty() {
                    let pr_results = join_all(pr_pairs.iter().map(|((root, br), common_dir)| {
                        git_pr.refresh_pr_for_branch_detailed(
                            store,
                            events,
                            core_id,
                            root,
                            common_dir.as_deref(),
                            br,
                            poll_secs,
                            force_git,
                        )
                    }))
                    .await;
                    for entry in pr_results.into_iter().flatten() {
                        if entry.1 {
                            total_pc += 1;
                        }
                    }
                }
            }
            let uncached: Vec<String> = folders_to_refresh
                .into_iter()
                .filter(|f| {
                    let tr = f.trim();
                    !tr.is_empty()
                        && !finished_folders.contains(tr)
                        && !git_cache.contains_key(&format!("local::{}", tr))
                })
                .collect();
            if !uncached.is_empty() {
                did_git_pr_io = true;
                let res = git_pr
                    .refresh_folders_detailed(
                        store, events, core_id, uncached, force_git, poll_secs,
                    )
                    .await;
                total_gc += res.git_changed;
                total_pc += res.pr_changed;
            }
            if total_gc > 0 || total_pc > 0 {
                let _ = events.send(DomainEvent::GitPrUpdated {
                    core_id: core_id.to_string(),
                    git_count: total_gc,
                    pr_count: total_pc,
                });
            }
        }

        let fresh = match coordinator.rebuild_live_forest(core_client).await {
            Ok(live) => {
                let next_live_views = live.views();
                let (core, tables) = (live.core, live.tables);
                drop(live.forest);
                for (tid, next_view) in &next_live_views {
                    if store
                        .cached_tables_for_snapshot()
                        .ok()
                        .and_then(|t| t.sessions.get(tid).map(|s| s.revision()))
                        .is_some_and(|r| r > next_view.revision)
                    {
                        continue;
                    }
                    let changed = !state
                        .last_live_views
                        .get(tid)
                        .is_some_and(|prev| session_views_equal_ignoring_epoch(prev, next_view));
                    if changed {
                        coordinator.emit_upserted(None, next_view.clone());
                    }
                }
                for old_tid in state.last_live_views.keys() {
                    if !next_live_views.contains_key(old_tid) {
                        coordinator.emit_removed(None, old_tid);
                    }
                }
                state.last_live_views = next_live_views;
                Some((core, tables))
            }
            Err(error) => {
                tracing::warn!(%error, "could not read sessions; views are not published");
                None
            }
        };

        tracing::Span::current().record("spaces", local_spaces);
        tracing::Span::current().record("tabs", total_tabs);
        tracing::Span::current().record("sessions_written", sessions_written);
        tracing::Span::current().record("finished_tabs", finished_tabs.len() as i64);
        let shared_ctx = fresh
            .filter(|_| !did_git_pr_io && !did_enrich_io)
            .map(|(snap, tables)| DeadlineEvalCtx {
                snap,
                settings,
                tables,
                evaluated_at_ms: now,
            });
        ReconcileOutcome {
            shared_ctx,
            evaluated_at_ms: now,
            shell_cleanup_due_at,
            missing_prune_due_at,
            live_claim_due_at,
            title_settle_due_at,
            closed_worktree_candidates,
        }
    }
    .instrument(span)
    .await
}

#[cfg(any(windows, test))]
fn ps_single_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

#[cfg(any(windows, test))]
fn build_windows_resume_argv(cwd: &str, agent_argv: Option<Vec<String>>) -> Vec<String> {
    let cd_stmt = format!(
        "Set-Location -LiteralPath {} -ErrorAction SilentlyContinue",
        ps_single_quote(cwd)
    );
    let script = if let Some(a_argv) = agent_argv {
        let mut iter = a_argv.iter();
        if let Some(exe) = iter.next() {
            let mut invoke = format!("& {}", ps_single_quote(exe));
            for arg in iter {
                invoke.push(' ');
                invoke.push_str(&ps_single_quote(arg));
            }
            format!("{}; {}", cd_stmt, invoke)
        } else {
            cd_stmt
        }
    } else {
        cd_stmt
    };
    vec![
        "powershell.exe".into(),
        "-NoLogo".into(),
        "-NoExit".into(),
        "-Command".into(),
        script,
    ]
}

#[cfg(unix)]
fn wrap_resume_command(cwd: String, agent_argv: Option<Vec<String>>) -> Vec<String> {
    if let Some(a_argv) = agent_argv {
        let mut out = vec![
            "sh".into(),
            "-c".into(),
            "s=\"${SHELL:-/bin/sh}\"; case \"$s\" in */zsh|*/bash) exec \"$s\" -lic 'cd -- \"$1\" 2>/dev/null || true; shift; \"$@\"; exec \"${SHELL:-/bin/sh}\" -li' \"$s\" \"$@\" ;; *) cd -- \"$1\" 2>/dev/null || true; shift; \"$@\"; exec \"$s\" -l ;; esac".into(),
            "sh".into(),
            cwd,
        ];
        out.extend(a_argv);
        out
    } else {
        vec![
            "sh".into(),
            "-c".into(),
            "s=\"${SHELL:-/bin/sh}\"; cd -- \"$1\" 2>/dev/null || true; case \"$s\" in */zsh|*/bash) exec \"$s\" -li ;; *) exec \"$s\" -l ;; esac".into(),
            "sh".into(),
            cwd,
        ]
    }
}

#[cfg(windows)]
fn wrap_resume_command(cwd: String, agent_argv: Option<Vec<String>>) -> Vec<String> {
    build_windows_resume_argv(&cwd, agent_argv)
}

pub fn build_resume_command(snapshot: &SessionSnapshot, app_home: &Path) -> Vec<String> {
    let agent = if snapshot.agent.is_empty() {
        "shell"
    } else {
        snapshot.agent.as_str()
    };
    let sid = snapshot.transcript_id.as_str();
    let sfile = snapshot.transcript_file.as_str();
    let cwd = if snapshot.cwd.is_empty() {
        clean_display_path(&home_dir())
    } else {
        snapshot.cwd.clone()
    };
    let plugin_dir_path = app_home.join("agent-hooks/claude-plugin");
    let has_plugin_dir = plugin_dir_path.is_dir();
    let plugin_dir = clean_display_path(&plugin_dir_path);

    let agent_argv: Option<Vec<String>> = match agent {
        "agy" => {
            let bin = crate::domain::agents::resolve_agent_executable_or_bin("agy");
            Some(if !sid.is_empty() {
                vec![bin, "--conversation".into(), sid.into()]
            } else {
                vec![bin, "--continue".into()]
            })
        }
        "claude" => {
            let bin = crate::domain::agents::resolve_agent_executable_or_bin("claude");
            let mut v = vec![bin];
            if has_plugin_dir {
                v.push("--plugin-dir".into());
                v.push(plugin_dir);
            }
            if !sid.is_empty() {
                v.push("--resume".into());
                v.push(sid.into());
            }
            Some(v)
        }
        "codex" => {
            let bin = crate::domain::agents::resolve_agent_executable_or_bin("codex");
            let mut v = vec![bin, "--no-daemon".into()];
            v.extend(crate::workers::pending_prs::codex_git_hook_args(app_home));
            if !sid.is_empty() {
                v.push("resume".into());
                v.push(sid.into());
            }
            Some(v)
        }
        "omp" => {
            let bin = crate::domain::agents::resolve_agent_executable_or_bin("omp");
            let mut v = vec![bin];
            v.extend(crate::workers::pending_prs::omp_git_hook_args(app_home));
            if snapshot.transcript_file_exists && !sfile.is_empty() {
                v.push(format!("--resume={}", sfile));
            }
            Some(v)
        }
        "omo" => {
            let bin = crate::domain::agents::resolve_agent_executable_or_bin("omo");
            Some(if snapshot.transcript_file_exists && !sfile.is_empty() {
                vec![bin, "--session".into(), sfile.into()]
            } else {
                vec![bin]
            })
        }
        other => crate::domain::agents::default_resume_args(
            other,
            sid,
            sfile,
            snapshot.transcript_file_exists,
        ),
    };

    wrap_resume_command(cwd, agent_argv)
}

pub(crate) fn random_hex_id(prefix: &str) -> String {
    let mut bytes = [0u8; 16];
    rand::rng().fill_bytes(&mut bytes);
    let mut s = String::with_capacity(prefix.len() + 32);
    s.push_str(prefix);
    for b in bytes {
        s.push_str(&format!("{:02x}", b));
    }
    s
}

pub(crate) fn collect_doc_terminal_ids(node: &Value, out: &mut Vec<String>) {
    let Some(obj) = node.as_object() else {
        return;
    };
    if let Some(ch) = obj.get("children").and_then(|v| v.as_array()) {
        for c in ch {
            collect_doc_terminal_ids(c, out);
        }
    }
    let tid_opt = obj
        .get("terminal")
        .or_else(|| obj.get("content").and_then(|c| c.get("terminal")))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(tid) = tid_opt
        && !out.iter().any(|existing| existing == tid)
    {
        out.push(tid.to_string());
    }
}

fn build_pane_layout_node(
    node: &Value,
    pane_to_slot: &HashMap<String, usize>,
) -> Option<PaneLayoutNode> {
    let obj = node.as_object()?;
    let size = obj.get("size").cloned();
    let node_type = obj.get("type").and_then(|v| v.as_str()).unwrap_or("");
    let is_container = matches!(node_type, "row" | "column" | "col" | "split")
        || (obj.contains_key("children")
            && obj.get("terminal").is_none()
            && obj.get("content").and_then(|c| c.get("terminal")).is_none()
            && obj.get("mod").is_none()
            && obj.get("content").and_then(|c| c.get("mod")).is_none());
    if is_container {
        let children_arr = obj.get("children").and_then(|v| v.as_array())?;
        let mut mapped = Vec::new();
        for ch in children_arr {
            if let Some(m) = build_pane_layout_node(ch, pane_to_slot) {
                mapped.push(m);
            }
        }
        if mapped.is_empty() {
            return None;
        }
        if mapped.len() == 1 {
            let mut single = mapped.into_iter().next().unwrap();
            if size.is_some()
                && let PaneLayoutNode::Leaf {
                    size: ref mut s, ..
                } = single
                && s.is_none()
            {
                *s = size;
            }
            return Some(single);
        }
        let split_type = if matches!(node_type, "row" | "column" | "col" | "split") {
            node_type.to_string()
        } else {
            "row".to_string()
        };
        return Some(PaneLayoutNode::Split {
            split_type,
            size,
            children: mapped,
        });
    }
    let pane_id = obj
        .get("id")
        .or_else(|| obj.get("pane"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    pane_to_slot
        .get(pane_id)
        .copied()
        .map(|slot_index| PaneLayoutNode::Leaf { slot_index, size })
}

pub fn build_pane_layout_from_tab(
    tab_root: &Value,
    lead_pane_id: &str,
    secondary_pane_ids: &[String],
) -> Option<PaneLayoutNode> {
    if secondary_pane_ids.is_empty() {
        return None;
    }
    let mut pane_to_slot = HashMap::new();
    if !lead_pane_id.is_empty() {
        pane_to_slot.insert(lead_pane_id.to_string(), 0usize);
    }
    for (i, pid) in secondary_pane_ids.iter().enumerate() {
        if !pid.is_empty() {
            pane_to_slot.insert(pid.clone(), i + 1);
        }
    }
    build_pane_layout_node(tab_root, &pane_to_slot)
}

fn make_terminal_block(tid: &str, size: Option<Value>) -> Value {
    let mut obj = serde_json::Map::new();
    obj.insert("id".into(), json!(random_hex_id("p")));
    obj.insert("type".into(), json!("block"));
    obj.insert("content".into(), json!({ "terminal": tid }));
    if let Some(sz) = size {
        obj.insert("size".into(), sz);
    }
    Value::Object(obj)
}

fn apply_layout_node_inner(
    node: &PaneLayoutNode,
    tids: &[String],
    used: &mut HashSet<usize>,
) -> Option<Value> {
    match node {
        PaneLayoutNode::Leaf { slot_index, size } => {
            let tid = tids.get(*slot_index)?;
            used.insert(*slot_index);
            Some(make_terminal_block(tid, size.clone()))
        }
        PaneLayoutNode::Split {
            split_type,
            size,
            children,
        } => {
            let mut rendered = Vec::new();
            for ch in children {
                if let Some(v) = apply_layout_node_inner(ch, tids, used) {
                    rendered.push(v);
                }
            }
            if rendered.is_empty() {
                return None;
            }
            if rendered.len() == 1 {
                let mut single = rendered.into_iter().next().unwrap();
                if let Some(sz) = size
                    && let Some(so) = single.as_object_mut()
                {
                    so.entry("size".to_string()).or_insert_with(|| sz.clone());
                }
                return Some(single);
            }
            let st = if matches!(split_type.as_str(), "row" | "column" | "col" | "split") {
                split_type.as_str()
            } else {
                "row"
            };
            let mut obj = serde_json::Map::new();
            obj.insert("id".into(), json!(random_hex_id("p")));
            obj.insert("type".into(), json!(st));
            if let Some(sz) = size {
                obj.insert("size".into(), sz.clone());
            }
            obj.insert("children".into(), Value::Array(rendered));
            Some(Value::Object(obj))
        }
    }
}

fn wrap_single_block_as_native_row(block: Value) -> Value {
    if block.get("type").and_then(|v| v.as_str()) == Some("row")
        && block.get("children").is_some_and(|v| v.is_array())
    {
        return block;
    }
    let mut b = block;
    if let Some(obj) = b.as_object_mut() {
        obj.entry("size".to_string())
            .or_insert_with(|| json!({ "weight": 1.0 }));
    }
    json!({
        "id": random_hex_id("p"),
        "type": "row",
        "children": [b],
    })
}

pub fn apply_pane_layout_to_tab(layout: Option<&PaneLayoutNode>, tids: &[String]) -> Value {
    if tids.is_empty() {
        return Value::Null;
    }
    let mut used = HashSet::new();
    let placed_opt = layout.and_then(|n| apply_layout_node_inner(n, tids, &mut used));
    let remaining: Vec<Value> = tids
        .iter()
        .enumerate()
        .filter(|(idx, _)| !used.contains(idx))
        .map(|(_, tid)| make_terminal_block(tid, None))
        .collect();

    match placed_opt {
        Some(placed) if remaining.is_empty() => wrap_single_block_as_native_row(placed),
        Some(placed) => {
            let mut children = vec![placed];
            children.extend(remaining);
            json!({
                "id": random_hex_id("p"),
                "type": "row",
                "children": children,
            })
        }
        None => {
            if tids.len() == 1 {
                wrap_single_block_as_native_row(make_terminal_block(&tids[0], None))
            } else {
                let children: Vec<Value> = tids
                    .iter()
                    .map(|tid| make_terminal_block(tid, None))
                    .collect();
                json!({
                    "id": random_hex_id("p"),
                    "type": "row",
                    "children": children,
                })
            }
        }
    }
}

pub(crate) fn build_keep_dormant_root(
    tab_id: &str,
    snap_val: Value,
    existing_root: Option<&Value>,
    lead_pane_id: Option<&str>,
) -> Value {
    let bare = normalize_tab_id(tab_id);
    let existing_row_id = existing_root
        .filter(|r| r.get("type").and_then(|v| v.as_str()) == Some("row"))
        .and_then(|r| r.get("id").and_then(|v| v.as_str()))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| random_hex_id("p"));
    let block_id = lead_pane_id
        .map(str::trim)
        .and_then(|s| s.rsplit('/').next())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| random_hex_id("p"));
    json!({
        "id": existing_row_id,
        "type": "row",
        "children": [{
            "id": block_id,
            "type": "block",
            "size": { "weight": 1.0 },
            "content": {
                "mod": "keep-dormant",
                "props": {
                    "tabId": bare,
                    "snapshot": snap_val,
                }
            }
        }],
    })
}

pub(crate) fn scrub_doc_after_tab_removed(
    val: &mut Value,
    removed_tab_id: &str,
    removed_space_id: Option<&str>,
) {
    let bare_tab = normalize_tab_id(removed_tab_id);
    let mut first_rem_space: Option<String> = None;
    let mut first_rem_tab: Option<String> = None;
    if let Some(spaces) = val.get_mut("spaces").and_then(|v| v.as_array_mut()) {
        let spaces_had_active = spaces.iter().any(|s| s.get("active").is_some());
        for sp in spaces.iter_mut() {
            if first_rem_space.is_none() {
                first_rem_space = sp.get("id").and_then(|v| v.as_str()).map(str::to_string);
            }
            if let Some(tabs) = sp.get_mut("tabs").and_then(|v| v.as_array_mut()) {
                let tabs_had_active = tabs.iter().any(|t| t.get("active").is_some());
                if tabs_had_active
                    && !tabs.is_empty()
                    && !tabs
                        .iter()
                        .any(|t| t.get("active").and_then(|v| v.as_bool()).unwrap_or(false))
                {
                    tabs[0]["active"] = json!(true);
                }
                if first_rem_tab.is_none() {
                    first_rem_tab = tabs
                        .iter()
                        .find(|t| t.get("active").and_then(|v| v.as_bool()).unwrap_or(false))
                        .or_else(|| tabs.first())
                        .and_then(|t| t.get("id").and_then(|v| v.as_str()))
                        .map(str::to_string);
                }
            }
        }
        if spaces_had_active
            && !spaces.is_empty()
            && !spaces
                .iter()
                .any(|s| s.get("active").and_then(|v| v.as_bool()).unwrap_or(false))
        {
            spaces[0]["active"] = json!(true);
        }
    }

    for key in ["focused_tab", "focusedTab"] {
        let matches = val
            .get(key)
            .and_then(|v| v.as_str())
            .is_some_and(|s| s == removed_tab_id || normalize_tab_id(s) == bare_tab);
        if matches {
            if let Some(ref rep) = first_rem_tab {
                val[key] = json!(rep);
            } else {
                val[key] = Value::Null;
            }
        }
    }
    if let Some(rem_sp) = removed_space_id {
        for key in ["focused_space", "focusedSpace"] {
            if val.get(key).and_then(|v| v.as_str()) == Some(rem_sp) {
                if let Some(ref rep) = first_rem_space {
                    val[key] = json!(rep);
                } else {
                    val[key] = Value::Null;
                }
            }
        }
    }
    if let Some(recent) = val.get_mut("recent").and_then(|v| v.as_array_mut()) {
        recent.retain(|item| {
            if let Some(s) = item.as_str() {
                return s != removed_tab_id
                    && normalize_tab_id(s) != bare_tab
                    && removed_space_id != Some(s);
            }
            if let Some(obj) = item.as_object() {
                for tk in ["tab", "tab_id", "tabId", "id"] {
                    if let Some(s) = obj.get(tk).and_then(|v| v.as_str())
                        && (s == removed_tab_id || normalize_tab_id(s) == bare_tab)
                    {
                        return false;
                    }
                }
                if let Some(rem_sp) = removed_space_id {
                    for sk in ["space", "space_id", "spaceId"] {
                        if obj.get(sk).and_then(|v| v.as_str()) == Some(rem_sp) {
                            return false;
                        }
                    }
                }
            }
            true
        });
    }
}

pub fn build_terminal_spawn_labels(space_id: &str, tab_id: &str) -> BTreeMap<String, String> {
    let mut labels = BTreeMap::new();
    labels.insert("herdr.space".into(), space_id.to_string());
    labels.insert("herdr.tab".into(), normalize_tab_id(tab_id));
    labels.insert("herdr.seen".into(), "1".into());
    labels.insert("where".into(), format!("space:{}", space_id));
    labels
}

#[derive(Clone, Debug, Default)]
pub struct CompoundResumeSpec {
    pub unsettle: bool,
    pub unarchive: bool,
    pub wake: bool,
    pub pin: bool,
    pub snooze_expired: bool,
    pub resume_if_unloaded: Option<bool>,
    pub fallback_snapshot: Option<SessionSnapshot>,
}

#[derive(Clone, Debug)]
pub struct ResumeOutcome {
    pub resumed: bool,
    pub seq: Option<i64>,
    #[cfg(test)]
    pub session: SessionAggregate,
    pub view: SessionView,
}

#[derive(Clone, Debug)]
pub enum ResumeError {
    InvalidInput(String),
    NotFound(String),
    Deleted,
    CoreDisconnected(String),
    Internal(String),
}

#[derive(Clone, Debug)]
pub struct DeleteOutcome {
    pub deleted: bool,
    pub seq: Option<i64>,
    pub killed_terminals: Vec<String>,
}

#[derive(Clone, Debug)]
pub enum DeleteSessionError {
    CoreDisconnected(String),
    Internal(String),
}

async fn kill_and_rm_terminals(
    core_client: &CoreClient,
    snap: Option<&CoreSnapshot>,
    tids: &[String],
) {
    for tid in tids {
        let already_finished = snap
            .and_then(|s| s.terminals.get(tid))
            .is_some_and(|t| t.term_state == "finished");
        if !already_finished {
            let _ = core_client.kill_terminal(tid).await;
        }
        let _ = core_client.rm_terminal(tid).await;
    }
}

pub(crate) const ORPHAN_CLEANUP_BATCH_LIMIT: usize = 4;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum OrphanFlushOutcome {
    Idle,
    MoreReady,
    PendingWait,
}

fn is_terminal_absent_err(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    lower.contains("not found")
        || lower.contains("not_found")
        || lower.contains("unknown terminal")
        || lower.contains("no such terminal")
        || lower.contains("does not exist")
        || lower.contains("already removed")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum OrphanRmOutcome {
    Confirmed,
    Failed,
    CoreMismatch,
}

async fn kill_and_rm_terminal_confirmed(
    core_client: &CoreClient,
    snap: Option<&CoreSnapshot>,
    tid: &str,
    expected_core_id: Option<&str>,
) -> OrphanRmOutcome {
    let already_finished = snap
        .and_then(|s| s.terminals.get(tid))
        .is_some_and(|t| t.term_state == "finished");
    if !already_finished
        && let Err(CoreScopedRpcError::CoreMismatch { expected, actual }) = core_client
            .kill_terminal_for_core(tid, expected_core_id)
            .await
    {
        tracing::warn!(
            tid,
            expected,
            ?actual,
            "herdr-core identity changed before orphan terminal.kill; retaining for matching Core"
        );
        return OrphanRmOutcome::CoreMismatch;
    }
    match core_client
        .rm_terminal_for_core(tid, expected_core_id)
        .await
    {
        Ok(()) => OrphanRmOutcome::Confirmed,
        Err(CoreScopedRpcError::Protocol(e)) if is_terminal_absent_err(&e) => {
            OrphanRmOutcome::Confirmed
        }
        Err(CoreScopedRpcError::CoreMismatch { expected, actual }) => {
            tracing::warn!(
                tid,
                expected,
                ?actual,
                "herdr-core identity changed before orphan terminal.rm; retaining for matching Core"
            );
            OrphanRmOutcome::CoreMismatch
        }
        Err(CoreScopedRpcError::Transport(e) | CoreScopedRpcError::Protocol(e)) => {
            tracing::warn!(
                tid,
                error = %e,
                "orphan terminal.rm failed; retaining for retry"
            );
            OrphanRmOutcome::Failed
        }
    }
}

async fn kill_and_rm_terminals_returning_failed(
    core_client: &CoreClient,
    snap: Option<&CoreSnapshot>,
    tids: &[String],
    expected_core_id: Option<&str>,
) -> Vec<String> {
    let mut failed = Vec::new();
    for (idx, tid) in tids.iter().enumerate() {
        match kill_and_rm_terminal_confirmed(core_client, snap, tid, expected_core_id).await {
            OrphanRmOutcome::Confirmed => {}
            OrphanRmOutcome::Failed => failed.push(tid.clone()),
            OrphanRmOutcome::CoreMismatch => {
                failed.extend(tids[idx..].iter().cloned());
                break;
            }
        }
    }
    failed
}

fn persist_deferred_orphan_cleanup(
    store: &Store,
    core_client: &CoreClient,
    min_version: Option<u64>,
    core_id: Option<String>,
    tids: Vec<String>,
) {
    if tids.is_empty() {
        return;
    }
    if let Err(error) = store.record_deferred_orphan_cleanup(DeferredOrphanCleanup {
        min_version,
        core_id,
        tids,
    }) {
        tracing::warn!(%error, "failed to persist deferred orphan cleanup entry");
    } else {
        core_client.notify_orphan_cleanup();
    }
}

pub(crate) async fn cleanup_spawned_after_doc_update_err(
    store: &Store,
    core_client: &CoreClient,
    tab_id: &str,
    spawned_terms: &[(String, Option<String>)],
    err: &crate::core_client::DocUpdateError,
) {
    if spawned_terms.is_empty() {
        return;
    }
    let snap = core_client.snapshot().await;
    let mut by_owner: BTreeMap<Option<String>, Vec<String>> = BTreeMap::new();
    for (tid, owner_cid) in spawned_terms {
        by_owner
            .entry(owner_cid.clone())
            .or_default()
            .push(tid.clone());
    }
    for (owner_cid, tids) in by_owner {
        let doc_res = core_client
            .referenced_doc_terminals_with_core(owner_cid.as_deref())
            .await;
        match err {
            crate::core_client::DocUpdateError::Definitive(_) => match doc_res {
                Ok((conn_cid, _, referenced)) => {
                    let effective_owner = owner_cid.clone().or(conn_cid);
                    let orphaned: Vec<String> = tids
                        .iter()
                        .filter(|tid| !referenced.contains(tid.as_str()))
                        .cloned()
                        .collect();
                    if !orphaned.is_empty() {
                        let failed = kill_and_rm_terminals_returning_failed(
                            core_client,
                            Some(&snap),
                            &orphaned,
                            effective_owner.as_deref(),
                        )
                        .await;
                        persist_deferred_orphan_cleanup(
                            store,
                            core_client,
                            None,
                            effective_owner,
                            failed,
                        );
                    }
                }
                Err(doc_err) => {
                    tracing::warn!(
                        tab_id,
                        %doc_err,
                        "retaining spawned terminals for retry because authoritative doc could not be read"
                    );
                    persist_deferred_orphan_cleanup(store, core_client, None, owner_cid, tids);
                }
            },
            crate::core_client::DocUpdateError::Uncertain {
                pre_write_version, ..
            } => match doc_res {
                Ok((conn_cid, Some(observed_ver), referenced))
                    if observed_ver > *pre_write_version =>
                {
                    let effective_owner = owner_cid.clone().or(conn_cid);
                    let orphaned: Vec<String> = tids
                        .iter()
                        .filter(|tid| !referenced.contains(tid.as_str()))
                        .cloned()
                        .collect();
                    if !orphaned.is_empty() {
                        let failed = kill_and_rm_terminals_returning_failed(
                            core_client,
                            Some(&snap),
                            &orphaned,
                            effective_owner.as_deref(),
                        )
                        .await;
                        persist_deferred_orphan_cleanup(
                            store,
                            core_client,
                            None,
                            effective_owner,
                            failed,
                        );
                    }
                }
                Ok((conn_cid, observed_ver, referenced)) => {
                    let effective_owner = owner_cid.clone().or(conn_cid);
                    let remaining: Vec<String> = tids
                        .iter()
                        .filter(|tid| !referenced.contains(tid.as_str()))
                        .cloned()
                        .collect();
                    if !remaining.is_empty() {
                        tracing::warn!(
                            tab_id,
                            pre_write_version,
                            ?observed_ver,
                            "retaining spawned terminals for retry until Core advances past pre_write_version"
                        );
                        persist_deferred_orphan_cleanup(
                            store,
                            core_client,
                            Some(*pre_write_version),
                            effective_owner,
                            remaining,
                        );
                    }
                }
                Err(doc_err) => {
                    tracing::warn!(
                        tab_id,
                        pre_write_version,
                        %doc_err,
                        "retaining spawned terminals for retry because authoritative doc could not be read"
                    );
                    persist_deferred_orphan_cleanup(
                        store,
                        core_client,
                        Some(*pre_write_version),
                        owner_cid,
                        tids,
                    );
                }
            },
        }
    }
}

pub(crate) async fn flush_deferred_orphan_cleanups_batch(
    store: &Store,
    core_client: &CoreClient,
    max_terminals: usize,
) -> OrphanFlushOutcome {
    if !store.has_deferred_orphan_cleanups() {
        return OrphanFlushOutcome::Idle;
    }
    let entries = match store.list_deferred_orphan_cleanups() {
        Ok(e) => e,
        Err(error) => {
            tracing::warn!(%error, "failed to load deferred orphan cleanups");
            return OrphanFlushOutcome::PendingWait;
        }
    };
    if entries.is_empty() {
        return OrphanFlushOutcome::Idle;
    }
    let snap = core_client.snapshot().await;
    if snap.core_id.is_some()
        && !entries
            .iter()
            .any(|e| e.core_id.is_none() || e.core_id == snap.core_id)
    {
        return OrphanFlushOutcome::PendingWait;
    }
    let Ok((live_core_id, observed_ver, referenced)) = core_client
        .referenced_doc_terminals_with_core(snap.core_id.as_deref())
        .await
    else {
        return OrphanFlushOutcome::PendingWait;
    };

    let mut resolved: HashSet<(Option<String>, String)> = HashSet::new();
    let mut failed: HashSet<(Option<String>, String)> = HashSet::new();
    let mut seen_attempted: HashSet<(Option<String>, String)> = HashSet::new();
    let mut attempted = 0usize;
    let mut hit_batch_cap = false;

    'entries: for entry in entries {
        if entry.core_id.is_some() && entry.core_id != live_core_id {
            continue;
        }
        let target_core_id = entry.core_id.as_deref().or(live_core_id.as_deref());
        let version_definitive = match entry.min_version {
            None => true,
            Some(min_ver) => observed_ver.is_some_and(|v| v > min_ver),
        };
        for tid in entry.tids {
            let key = (entry.core_id.clone(), tid.clone());
            if referenced.contains(tid.as_str()) {
                resolved.insert(key);
                continue;
            }
            if !version_definitive {
                continue;
            }
            if resolved.contains(&key) || seen_attempted.contains(&key) {
                continue;
            }
            if attempted >= max_terminals {
                hit_batch_cap = true;
                continue;
            }
            attempted += 1;
            seen_attempted.insert(key.clone());
            match kill_and_rm_terminal_confirmed(core_client, Some(&snap), &tid, target_core_id)
                .await
            {
                OrphanRmOutcome::Confirmed => {
                    resolved.insert(key);
                }
                OrphanRmOutcome::Failed => {
                    failed.insert(key);
                }
                OrphanRmOutcome::CoreMismatch => {
                    hit_batch_cap = false;
                    break 'entries;
                }
            }
        }
    }

    let remaining = store
        .apply_deferred_orphan_cleanup_batch(&resolved, &failed)
        .unwrap_or(1);
    if remaining == 0 {
        OrphanFlushOutcome::Idle
    } else if hit_batch_cap && !resolved.is_empty() {
        OrphanFlushOutcome::MoreReady
    } else {
        OrphanFlushOutcome::PendingWait
    }
}

fn find_tab_in_doc<'a>(val: &'a Value, tab_id: &str) -> Option<(&'a Value, &'a Value)> {
    let bare = normalize_tab_id(tab_id);
    let spaces = val.get("spaces")?.as_array()?;
    for sp in spaces {
        let Some(tabs) = sp.get("tabs").and_then(|v| v.as_array()) else {
            continue;
        };
        for tb in tabs {
            let matches = tb
                .get("id")
                .and_then(|v| v.as_str())
                .is_some_and(|s| s == tab_id || normalize_tab_id(s) == bare);
            if matches {
                return Some((sp, tb));
            }
        }
    }
    None
}

fn inspect_doc_tab_panes(
    tab_val: &Value,
    terminals: &BTreeMap<String, CoreTerminal>,
    tab_id: &str,
    sp_folder: &str,
    fallback_title: &str,
    now: i64,
) -> (bool, bool, Option<SessionSnapshot>, Vec<String>) {
    let mut doc_tids = Vec::new();
    let Some(root) = tab_val.get("root") else {
        return (false, false, None, doc_tids);
    };
    collect_doc_terminal_ids(root, &mut doc_tids);
    let has_live_term = doc_tids.iter().any(|tid| {
        !terminals
            .get(tid)
            .is_some_and(|t| t.term_state == "finished")
    });

    let mut has_dormant_pane = false;
    fn walk_mods(node: &Value, has_dormant: &mut bool) {
        let Some(obj) = node.as_object() else {
            return;
        };
        if let Some(ch) = obj.get("children").and_then(|v| v.as_array()) {
            for c in ch {
                walk_mods(c, has_dormant);
            }
        }
        let mod_name = obj
            .get("mod")
            .or_else(|| obj.get("content").and_then(|c| c.get("mod")))
            .and_then(|v| v.as_str());
        if matches!(mod_name, Some("keep-dormant") | Some("t3-dormant")) {
            *has_dormant = true;
        }
    }
    walk_mods(root, &mut has_dormant_pane);
    let mut doc_snap = None;
    let mut dummy = Vec::new();
    collect_doc_dormant_snapshot(
        root,
        tab_id,
        sp_folder,
        fallback_title,
        now,
        &mut doc_snap,
        &mut dummy,
    );
    (has_live_term, has_dormant_pane, doc_snap, doc_tids)
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn attach_tab_into_doc_or_recreate_space(
    val: &mut Value,
    tab_id: &str,
    preferred_space_id: &str,
    new_space_id: &str,
    space_folder: &str,
    space_name: &str,
    branch: Option<&str>,
    tab_name: &str,
    root_val: Value,
) -> crate::domain::doc_canonical::AttachOutcome {
    let mut owned_terminals = Vec::new();
    collect_doc_terminal_ids(&root_val, &mut owned_terminals);
    let mut next_id = || random_hex_id("sp");
    crate::domain::doc_canonical::attach_tab_transaction(
        val,
        tab_id,
        preferred_space_id,
        new_space_id,
        space_folder,
        space_name,
        branch,
        tab_name,
        root_val,
        &owned_terminals,
        &mut next_id,
    )
}

#[cfg(test)]
pub async fn unload_local_session(
    coordinator: &SessionCoordinator,
    core_client: &CoreClient,
    tab_id: &str,
    force_allow_active: bool,
) -> Result<Option<AppliedSession>, String> {
    let guard = coordinator.tab_locks().lock(tab_id).await;
    unload_local_session_locked(&guard, coordinator, core_client, tab_id, force_allow_active).await
}

pub async fn unload_local_session_locked(
    guard: &TabLockGuard,
    coordinator: &SessionCoordinator,
    core_client: &CoreClient,
    tab_id: &str,
    force_allow_active: bool,
) -> Result<Option<AppliedSession>, String> {
    let why = if force_allow_active {
        Unload::Forced
    } else {
        Unload::Asked
    };
    unload_tab(guard, coordinator, core_client, tab_id, why).await
}

/// Puts a thread to sleep that the user did not ask to: also a command in one of its panes keeps it awake.
pub async fn unload_idle_session_locked(
    guard: &TabLockGuard,
    coordinator: &SessionCoordinator,
    core_client: &CoreClient,
    tab_id: &str,
) -> Result<Option<AppliedSession>, String> {
    unload_tab(guard, coordinator, core_client, tab_id, Unload::Idle).await
}

/// Why a tab goes to sleep, which decides what may still run in it.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Unload {
    Forced,
    /// The user asked for it: only a busy agent refuses.
    Asked,
    /// Nobody asked: a running command refuses too.
    Idle,
    /// Core lost its agent: every shell must be untouched.
    LostAgent,
}

/// The tab lock does not hold back the user, who can type or split a pane at any time. So unless it is
/// `Forced` only the terminals that were judged are killed, and if the user did not ask for it they are
/// checked again once the tab shows the Resume card instead of them.
async fn unload_tab(
    guard: &TabLockGuard,
    coordinator: &SessionCoordinator,
    core_client: &CoreClient,
    tab_id: &str,
    why: Unload,
) -> Result<Option<AppliedSession>, String> {
    let force_allow_active = why == Unload::Forced;
    debug_assert_eq!(guard.tab_id(), tab_id);
    let store = coordinator.store();
    let span = tracing::info_span!("worker.reconciler.unload_session", tab_id = %tab_id);
    async move {
        let mut snap = core_client.snapshot().await;
        if !snap.connected {
            return Err("herdr-core is disconnected".to_string());
        }
        let existing = store.get_session(tab_id).ok().flatten().map(|(s, _)| s);
        let lost = {
            let panes: Vec<&CorePane> = snap.panes.iter().filter(|p| p.tab == tab_id).collect();
            lost_agents(&panes, &snap.terminals, existing.as_ref())
        };
        if !lost.is_empty() {
            snap = std::sync::Arc::new(with_lost_agents(&snap, &lost));
        }
        let tab_panes: Vec<&CorePane> = snap.panes.iter().filter(|p| p.tab == tab_id).collect();
        let term_panes: Vec<&CorePane> = tab_panes
            .iter()
            .copied()
            .filter(|p| p.terminal.is_some())
            .collect();
        if term_panes.is_empty() {
            return Ok(None);
        }

        let has_live_children = has_live_descendants_in_snapshot(&snap, tab_id);
        if has_live_children {
            return Ok(None);
        }
        if !force_allow_active && term_panes.iter().any(|p| is_pane_busy(p, &snap.terminals)) {
            return Ok(None);
        }
        let addrs: Vec<String> = term_panes
            .iter()
            .filter_map(|p| p.terminal.clone())
            .collect();
        if why == Unload::Idle
            && (coordinator.commands().keeps_output(tab_id, now_ms())
                || any_runs_command_now(core_client, &addrs).await)
        {
            return Ok(None);
        }

        let pane_meta: Vec<(String, bool)> = term_panes
            .iter()
            .map(|p| {
                let t = p.terminal.as_ref().and_then(|a| snap.terminals.get(a));
                let ag = t
                    .map(|tm| detect_terminal_agent_kind(tm, Some(p)))
                    .unwrap_or_default();
                let has_sid = ag != "shell"
                    && t.is_some_and(|tm| {
                        [
                            "keep.session_id",
                            "t3.session_id",
                            "keep.session_file",
                            "t3.session_file",
                        ]
                        .iter()
                        .any(|k| tm.labels.get(*k).is_some_and(|v| !v.trim().is_empty()))
                    });
                (ag, has_sid)
            })
            .collect();
        let lead_idx = pick_lead_pane_index(&pane_meta, |m| Some(m.0.as_str()), |m| m.1);
        let lead_pane = term_panes[lead_idx];
        let lead_addr = match lead_pane.terminal.as_ref() {
            Some(a) => a.clone(),
            None => return Ok(None),
        };
        let lead_term = snap.terminals.get(&lead_addr);
        let space_obj: Option<&CoreSpace> = snap
            .spaces
            .iter()
            .find(|sp| sp.tabs.iter().any(|t| t.id == tab_id));

        let hc_detail = core_client.get_terminal(&lead_addr).await.ok();
        let mut labels = lead_term.map(|t| t.labels.clone()).unwrap_or_default();
        if let Some(obj) = hc_detail
            .as_ref()
            .and_then(|d| d.get("labels"))
            .and_then(|v| v.as_object())
        {
            for (k, v) in obj {
                if let Some(s) = v.as_str() {
                    labels.insert(k.clone(), s.to_string());
                }
            }
        }

        let cwd = hc_detail
            .as_ref()
            .and_then(|d| d.pointer("/foreground/cwd"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                lead_term
                    .map(|t| t.cwd.as_str())
                    .filter(|s| !s.trim().is_empty())
            })
            .or_else(|| {
                hc_detail
                    .as_ref()
                    .and_then(|d| d.get("cwd"))
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.trim().is_empty())
            })
            .or_else(|| (!lead_pane.cwd.trim().is_empty()).then_some(lead_pane.cwd.as_str()))
            .or_else(|| {
                space_obj
                    .map(|sp| sp.folder.as_str())
                    .filter(|s| !s.trim().is_empty())
            })
            .map(str::to_string)
            .unwrap_or_else(|| clean_display_path(&home_dir()));
        // The user can have left the folder in the shell that replaced a lost agent. Core started
        // that shell in the last folder of the agent.
        let lost_cwd = async |addr: Option<&String>| -> Option<String> {
            let addr = addr.filter(|a| lost.contains_key(*a))?;
            let file = label_of(
                snap.terminals.get(addr)?,
                ["keep.session_file", "t3.session_file"],
            )
            .or_else(|| existing.as_ref()?.transcript_file())
            .unwrap_or("")
            .to_string();
            let from_transcript = tokio::task::spawn_blocking(move || read_transcript_cwd(&file));
            if let Some(cwd) = from_transcript.await.ok().flatten() {
                return Some(cwd);
            }
            let detail = core_client.get_terminal(addr).await.ok()?;
            Some(detail.get("cwd")?.as_str()?.to_string())
        };
        let cwd = lost_cwd(Some(&lead_addr)).await.unwrap_or(cwd);

        let git_cache = store.list_git_cache().unwrap_or_default();
        let norm_cwd = normalize_folder(&cwd);
        let gi = git_cache
            .get(&format!("local::{}", cwd))
            .or_else(|| git_cache.get(&format!("local::{}", norm_cwd)))
            .or_else(|| {
                space_obj
                    .map(|sp| normalize_folder(&sp.folder))
                    .and_then(|sf| git_cache.get(&format!("local::{}", sf)))
            });
        let branch = lead_pane
            .branch
            .clone()
            .or_else(|| gi.and_then(|g| g.branch.clone()));

        let read_argv_arr = |ptr: Option<&Value>| -> Vec<String> {
            ptr.and_then(|x| x.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default()
        };
        let fg_argv = read_argv_arr(
            hc_detail
                .as_ref()
                .and_then(|d| d.pointer("/foreground/argv")),
        );
        let fg_name_raw = hc_detail
            .as_ref()
            .and_then(|d| d.pointer("/foreground/name"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let lead_live_shell = lead_term.is_some_and(|t| {
            !t.has_live_agent_status
                && terminal_program_is_shell(t)
                && !shell_argv_has_command_flag(if fg_argv.is_empty() {
                    &t.fg_argv
                } else {
                    &fg_argv
                })
        }) && lead_pane.program_is_agent != Some(true)
            && !(!fg_name_raw.is_empty() && !crate::core_client::is_shell_program(fg_name_raw));

        // F-11: Never inherit sticky keep.agent / t3.agent / lead_pane.app / wrapper top_argv
        // when detect_terminal_agent_kind already determined the pane is back at an interactive shell.
        let term_detect = lead_term
            .map(|t| detect_terminal_agent_kind(t, Some(lead_pane)))
            .unwrap_or_default();
        let mut agent_kind = if term_detect == "shell" || lead_live_shell {
            "shell".to_string()
        } else if !term_detect.is_empty() {
            term_detect
        } else {
            let fg_arg_kind = detect_agent_from_argv(&fg_argv);
            let hc_cands = [
                labels.get("keep.agent").map(String::as_str).unwrap_or(""),
                labels.get("t3.agent").map(String::as_str).unwrap_or(""),
                hc_detail
                    .as_ref()
                    .and_then(|d| d.pointer("/status/app"))
                    .and_then(|v| v.as_str())
                    .unwrap_or(""),
                fg_name_raw,
                lead_pane.app.as_str(),
                lead_pane.program.as_str(),
                hc_detail
                    .as_ref()
                    .and_then(|d| d.get("agent"))
                    .and_then(|v| v.as_str())
                    .unwrap_or(""),
            ];
            hc_cands
                .iter()
                .map(|raw| detect_agent_kind(raw))
                .chain(std::iter::once(fg_arg_kind))
                .find(|k| !k.is_empty() && k != "shell")
                .unwrap_or_else(|| "shell".to_string())
        };

        let mut session_id = String::new();
        let mut pending_session_id: Option<String> = None;
        let mut session_file = String::new();
        let mut session_file_exists = false;
        let mut discovered_title = String::new();

        if agent_kind != "shell" && !agent_kind.is_empty() {
            session_id = labels
                .get("keep.session_id")
                .or_else(|| labels.get("t3.session_id"))
                .cloned()
                .unwrap_or_default();
            session_file = labels
                .get("keep.session_file")
                .or_else(|| labels.get("t3.session_file"))
                .cloned()
                .unwrap_or_default();

            // F-12: Consume persisted live claim when labels weren't stamped (e.g. codex/omp/omo/agy).
            if let Some(ref ex_rec) = existing
                && ex_rec.live_agent() == Some(agent_kind.as_str())
            {
                if session_id.trim().is_empty()
                    && let Some(lsid) = ex_rec.transcript_id()
                {
                    session_id = lsid.to_string();
                }
                if session_file.trim().is_empty()
                    && let Some(lsfile) = ex_rec.transcript_file()
                {
                    session_file = lsfile.to_string();
                }
            }

            if agent_kind == "agy" {
                session_file.clear();
                let pending_sid = labels
                    .get("keep.pending_session_id")
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty() && s != session_id.trim());
                let resolved_from_pending = if let Some(psid) = pending_sid {
                    let psid_probe = psid.clone();
                    match tokio::task::spawn_blocking(move || {
                        resolve_agy_conversation_default(&psid_probe)
                    })
                    .await
                    {
                        Ok(
                            AgyConversationResolution::Root {
                                conversation_id,
                                title,
                            }
                            | AgyConversationResolution::SubagentOfRoot {
                                root_id: conversation_id,
                                root_title: title,
                            },
                        ) => {
                            session_id = conversation_id;
                            pending_session_id = None;
                            if !title.is_empty() {
                                discovered_title = title;
                            }
                            true
                        }
                        Ok(AgyConversationResolution::UnresolvedSubagent) => {
                            pending_session_id = None;
                            false
                        }
                        Ok(AgyConversationResolution::NotFound) | Err(_) => {
                            pending_session_id = Some(psid);
                            false
                        }
                    }
                } else {
                    false
                };
                if !resolved_from_pending && !session_id.trim().is_empty() {
                    let sid_check = session_id.clone();
                    let live_sid_fallback = existing
                        .as_ref()
                        .filter(|e| e.live_agent() == Some("agy"))
                        .and_then(|e| e.transcript_id().map(str::to_string))
                        .filter(|s| !s.trim().is_empty());
                    if let Ok((res, live_res)) = tokio::task::spawn_blocking(move || {
                        let r1 = resolve_agy_conversation_default(&sid_check);
                        let r2 = live_sid_fallback
                            .as_deref()
                            .filter(|s| *s != sid_check.trim())
                            .map(resolve_agy_conversation_default);
                        (r1, r2)
                    })
                    .await
                    {
                        match res {
                            AgyConversationResolution::Root {
                                conversation_id,
                                title,
                            }
                            | AgyConversationResolution::SubagentOfRoot {
                                root_id: conversation_id,
                                root_title: title,
                            } => {
                                session_id = conversation_id;
                                if discovered_title.is_empty() && !title.is_empty() {
                                    discovered_title = title;
                                }
                            }
                            AgyConversationResolution::UnresolvedSubagent => {
                                session_id.clear();
                                if let Some(
                                    AgyConversationResolution::Root {
                                        conversation_id,
                                        title,
                                    }
                                    | AgyConversationResolution::SubagentOfRoot {
                                        root_id: conversation_id,
                                        root_title: title,
                                    },
                                ) = live_res
                                {
                                    session_id = conversation_id;
                                    if discovered_title.is_empty() && !title.is_empty() {
                                        discovered_title = title;
                                    }
                                }
                            }
                            AgyConversationResolution::NotFound => {
                                if let Some(
                                    AgyConversationResolution::Root {
                                        conversation_id,
                                        title,
                                    }
                                    | AgyConversationResolution::SubagentOfRoot {
                                        root_id: conversation_id,
                                        root_title: title,
                                    },
                                ) = live_res
                                {
                                    session_id = conversation_id;
                                    if discovered_title.is_empty() && !title.is_empty() {
                                        discovered_title = title;
                                    }
                                }
                            }
                        }
                    }
                }
            }

            let sf_clone = session_file.clone();
            session_file_exists = if sf_clone.is_empty() {
                false
            } else {
                tokio::task::spawn_blocking(move || {
                    expand_tilde_nonempty(&sf_clone).is_some_and(|p| p.is_file())
                })
                .await
                .unwrap_or(false)
            };

            let term_turn = lead_term.map(|t| t.turn).or_else(|| {
                hc_detail
                    .as_ref()
                    .and_then(|d| d.get("turn"))
                    .and_then(|v| v.as_i64())
            });
            let lead_status_str = normalize_pane_status(Some(lead_pane), lead_term);
            let lead_reported = lead_term.is_some_and(|t| t.reported || t.status != "idle");
            let lead_fg_name = hc_detail
                .as_ref()
                .and_then(|d| d.pointer("/foreground/name"))
                .and_then(|v| v.as_str())
                .or_else(|| lead_term.map(|t| t.program.as_str()))
                .unwrap_or("");
            let skip_untouched_fallback = (session_id.is_empty()
                && session_file.is_empty()
                && term_turn.unwrap_or(0) == 0
                && lead_status_str == "idle")
                || !can_scan_fallback_sessions(lead_reported, term_turn.unwrap_or(0), lead_fg_name);
            if !skip_untouched_fallback
                && (session_id.is_empty() || (!session_file_exists && agent_kind != "agy"))
            {
                let all_sessions = store.list_sessions().unwrap_or_default();
                let claimed_by_tab = collect_claimed_sessions(&snap, &all_sessions);
                let min_modified_ms = lead_term
                    .and_then(|t| t.created_ms)
                    .or_else(|| {
                        hc_detail
                            .as_ref()
                            .and_then(|d| d.get("created_ms"))
                            .and_then(|v| v.as_i64())
                    })
                    .or_else(|| existing.as_ref().map(|m| m.created_at()));
                let started_at_ms = existing
                    .as_ref()
                    .and_then(|m| m.agent_started_at_ms())
                    .or_else(|| lead_term.and_then(|t| t.working_since.or(t.created_ms)))
                    .or(min_modified_ms);
                let fg_pid = hc_detail
                    .as_ref()
                    .and_then(|d| d.pointer("/foreground/pid"))
                    .and_then(|v| v.as_u64())
                    .and_then(|n| u32::try_from(n).ok())
                    .filter(|&n| n > 0)
                    .or_else(|| lead_term.and_then(|t| t.foreground_pid));
                let filter = build_discovery_filter_for_tab(
                    tab_id,
                    min_modified_ms,
                    started_at_ms,
                    fg_pid,
                    &claimed_by_tab,
                );
                let ag_c = agent_kind.clone();
                let cwd_c = cwd.clone();
                let sid_c = session_id.clone();
                let (disc, exists) = tokio::task::spawn_blocking(move || {
                    let disc = if ag_c == "agy" {
                        read_agy_conversation_meta_filtered(&cwd_c, &sid_c, Some(&filter))
                            .unwrap_or_default()
                    } else {
                        discover_session_filtered(&ag_c, &cwd_c, Some(&filter))
                    };
                    let exists =
                        expand_tilde_nonempty(&disc.session_file).is_some_and(|p| p.is_file());
                    (disc, exists)
                })
                .await
                .unwrap_or_default();
                if session_id.is_empty() && !disc.session_id.is_empty() {
                    session_id = disc.session_id;
                }
                if !session_file_exists && exists {
                    session_file = disc.session_file;
                    session_file_exists = true;
                }
                if agent_kind == "agy" && !disc.title.is_empty() {
                    discovered_title = disc.title;
                }
            }
        }

        // Capture secondary split panes in exact slot order (matching build_pane_layout_from_tab).
        let mut raw_secondary: Vec<(SecondaryPaneSnapshot, String, String)> = Vec::new();
        for (idx, p) in term_panes.iter().enumerate() {
            if idx == lead_idx {
                continue;
            }
            let t = p.terminal.as_ref().and_then(|a| snap.terminals.get(a));
            let sec_agent = t
                .map(|tm| detect_terminal_agent_kind(tm, Some(p)))
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| "shell".to_string());
            let (mut sec_sid, mut sec_pending_sid_out, mut sec_sfile) = if sec_agent == "shell" {
                (String::new(), None, String::new())
            } else {
                let sid = t
                    .and_then(|tm| {
                        tm.labels
                            .get("keep.session_id")
                            .or_else(|| tm.labels.get("t3.session_id"))
                    })
                    .map(|s| s.trim().to_string())
                    .unwrap_or_default();
                let sfile = t
                    .and_then(|tm| {
                        tm.labels
                            .get("keep.session_file")
                            .or_else(|| tm.labels.get("t3.session_file"))
                    })
                    .map(|s| s.trim().to_string())
                    .unwrap_or_default();
                if sec_agent == "agy" {
                    let sec_pending_sid = t
                        .and_then(|tm| tm.labels.get("keep.pending_session_id"))
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty() && s != &sid);
                    if !sid.is_empty() || sec_pending_sid.is_some() {
                        let sid_check = sid.clone();
                        let psid_copy = sec_pending_sid.clone();
                        match tokio::task::spawn_blocking(move || {
                            let pending_res =
                                psid_copy.as_deref().map(resolve_agy_conversation_default);
                            let sid_res = (!sid_check.trim().is_empty())
                                .then(|| resolve_agy_conversation_default(&sid_check));
                            (pending_res, sid_res)
                        })
                        .await
                        {
                            Ok((
                                Some(
                                    AgyConversationResolution::Root {
                                        conversation_id, ..
                                    }
                                    | AgyConversationResolution::SubagentOfRoot {
                                        root_id: conversation_id,
                                        ..
                                    },
                                ),
                                _,
                            )) => (conversation_id, None, String::new()),
                            Ok((pending_res, sid_res)) => {
                                let kept_pending = match pending_res {
                                    Some(AgyConversationResolution::NotFound) => sec_pending_sid,
                                    _ => None,
                                };
                                let resolved_sid = match sid_res {
                                    Some(
                                        AgyConversationResolution::Root {
                                            conversation_id, ..
                                        }
                                        | AgyConversationResolution::SubagentOfRoot {
                                            root_id: conversation_id,
                                            ..
                                        },
                                    ) => conversation_id,
                                    Some(AgyConversationResolution::UnresolvedSubagent) => {
                                        String::new()
                                    }
                                    Some(AgyConversationResolution::NotFound) | None => sid,
                                };
                                (resolved_sid, kept_pending, String::new())
                            }
                            Err(_) => (sid, sec_pending_sid, String::new()),
                        }
                    } else {
                        (String::new(), None, String::new())
                    }
                } else {
                    (sid, None, sfile)
                }
            };
            let sec_cwd = t
                .map(|tm| tm.cwd.as_str())
                .filter(|s| !s.trim().is_empty())
                .or_else(|| (!p.cwd.trim().is_empty()).then_some(p.cwd.as_str()))
                .unwrap_or(&cwd)
                .to_string();
            let sec_cwd = lost_cwd(p.terminal.as_ref()).await.unwrap_or(sec_cwd);
            if sec_agent != "shell"
                && sec_sid.is_empty()
                && let Some(prev_sec) = existing.as_ref().and_then(|e| e.snapshot()).and_then(|s| {
                    s.secondary_panes.iter().find(|p_old| {
                        p_old.agent == sec_agent
                            && canonical_folder_key(&p_old.cwd) == canonical_folder_key(&sec_cwd)
                            && (!p_old.transcript_id.trim().is_empty()
                                || !p_old.transcript_file.trim().is_empty())
                    })
                })
            {
                if sec_sid.is_empty() {
                    sec_sid = prev_sec.transcript_id.clone();
                }
                if sec_pending_sid_out.is_none() {
                    sec_pending_sid_out = prev_sec.pending_transcript_id.clone();
                }
                if sec_agent != "agy" && sec_sfile.is_empty() {
                    sec_sfile = prev_sec.transcript_file.clone();
                }
            }
            let sec_title = t
                .map(|tm| {
                    if !tm.agent_title.is_empty() {
                        tm.agent_title.as_str()
                    } else {
                        tm.title.as_str()
                    }
                })
                .unwrap_or(p.title.as_str())
                .to_string();
            raw_secondary.push((
                SecondaryPaneSnapshot {
                    agent: sec_agent,
                    transcript_id: sec_sid,
                    pending_transcript_id: sec_pending_sid_out,
                    transcript_file: sec_sfile.clone(),
                    transcript_file_exists: false,
                    cwd: sec_cwd,
                    branch: p.branch.clone(),
                    title: sec_title,
                },
                sec_sfile,
                p.pane.clone(),
            ));
        }
        let sec_pane_ids: Vec<String> = raw_secondary
            .iter()
            .map(|(_, _, pid)| pid.clone())
            .collect();
        let secondary_panes: Vec<SecondaryPaneSnapshot> = if raw_secondary.is_empty() {
            Vec::new()
        } else {
            tokio::task::spawn_blocking(move || {
                raw_secondary
                    .into_iter()
                    .map(|(mut sec, sfile, _)| {
                        sec.transcript_file_exists = !sfile.is_empty()
                            && expand_tilde_nonempty(&sfile).is_some_and(|p| p.is_file());
                        sec
                    })
                    .collect()
            })
            .await
            .unwrap_or_default()
        };

        let raw_screen = core_client
            .read_terminal(&lead_addr, 28)
            .await
            .unwrap_or_default();
        let preview_lines = sanitize_preview_lines(&raw_screen, DORMANT_PREVIEW_LINE_CAP);

        let settings = store.get_settings_map().unwrap_or_default();
        let is_scratch = is_scratch_folder(&cwd, &settings)
            || (is_home_folder(&cwd) && !gi.map(|g| g.is_git).unwrap_or(false))
            || space_obj.map(|s| s.name == "No project").unwrap_or(false)
            || existing
                .as_ref()
                .and_then(|m| m.snapshot().map(|s| s.is_scratch))
                .unwrap_or(false);

        if agent_kind.is_empty() {
            agent_kind = "shell".into();
        }

        let now = now_ms();
        let title = existing
            .as_ref()
            .map(|m| m.title().to_string())
            .filter(|s| !s.is_empty())
            .or_else(|| (!discovered_title.is_empty()).then_some(discovered_title))
            .or_else(|| space_obj.map(|s| s.name.clone()))
            .unwrap_or_else(|| "Session".to_string());

        let bare_tab_id = normalize_tab_id(tab_id);
        let mut base_snapshot = SessionSnapshot {
            tab_id: bare_tab_id.clone(),
            agent: agent_kind.clone(),
            machine: None,
            transcript_id: session_id,
            pending_transcript_id: pending_session_id,
            transcript_file: session_file,
            transcript_file_exists: session_file_exists,
            cwd,
            branch,
            is_scratch,
            title: title.clone(),
            preview_lines,
            captured_at: now,
            secondary_panes,
            pane_layout: None,
        };

        let lead_pane_id = lead_pane.pane.clone();
        let mut captured_tids: Vec<String> = term_panes
            .iter()
            .filter_map(|p| p.terminal.clone())
            .collect();
        let mut prev_doc_root: Option<Value> = None;
        let mut final_snapshot = base_snapshot.clone();

        // Step 1 (Atomic Pillar 1): Update herdr-app doc CAS BEFORE killing terminals so herdr-app
        // never purges a solo-terminal tab when headless or busy, and never races multiple clients.
        let doc_res = core_client
            .update_herdr_app_doc(|existed, val| {
                if !existed {
                    return Err("herdr-app doc missing".to_string());
                }
                let spaces = val
                    .get_mut("spaces")
                    .and_then(|v| v.as_array_mut())
                    .ok_or_else(|| "herdr-app doc missing spaces".to_string())?;
                for sp in spaces.iter_mut() {
                    let Some(tabs) = sp.get_mut("tabs").and_then(|v| v.as_array_mut()) else {
                        continue;
                    };
                    for tb in tabs.iter_mut() {
                        let matches = tb
                            .get("id")
                            .and_then(|v| v.as_str())
                            .is_some_and(|s| s == tab_id || normalize_tab_id(s) == bare_tab_id);
                        if !matches {
                            continue;
                        }
                        let root_val = tb.get("root").cloned().unwrap_or(Value::Null);
                        let mut doc_tids = Vec::new();
                        collect_doc_terminal_ids(&root_val, &mut doc_tids);
                        let already_dormant =
                            root_has_keep_dormant(&root_val) && doc_tids.is_empty();
                        if already_dormant {
                            return Ok((None::<Value>, false));
                        }
                        for t in doc_tids {
                            if !captured_tids.contains(&t) {
                                if !force_allow_active {
                                    return Ok((None::<Value>, false));
                                }
                                captured_tids.push(t);
                            }
                        }
                        prev_doc_root = Some(root_val.clone());
                        let layout =
                            build_pane_layout_from_tab(&root_val, &lead_pane_id, &sec_pane_ids);
                        base_snapshot.pane_layout = layout;
                        final_snapshot = base_snapshot.clone();
                        let snap_json =
                            serde_json::to_value(&final_snapshot).map_err(|e| e.to_string())?;
                        tb["root"] = build_keep_dormant_root(
                            &bare_tab_id,
                            snap_json,
                            Some(&root_val),
                            Some(&lead_pane_id),
                        );
                        return Ok((prev_doc_root.clone(), true));
                    }
                }
                Err(format!("tab {} not found in herdr-app doc", tab_id))
            })
            .await;

        let Some(prev_root_saved) = doc_res? else {
            return Ok(None);
        };

        let fallback_tab = CoreTab {
            id: tab_id.to_string(),
            ..Default::default()
        };
        let live_summary = evaluate_tab_live(
            &tab_panes,
            &snap.terminals,
            space_obj
                .and_then(|sp| sp.tabs.iter().find(|t| t.id == tab_id))
                .unwrap_or(&fallback_tab),
            now,
        );
        let init_space_id = space_obj.map(|s| s.id.clone()).unwrap_or_default();
        let tctx = coordinator.transition_ctx(now);

        let mut in_use = why == Unload::Idle && any_runs_command_now(core_client, &addrs).await;
        if why == Unload::LostAgent {
            for addr in &addrs {
                let finished = snap
                    .terminals
                    .get(addr)
                    .is_some_and(|t| t.term_state == "finished");
                if !finished && shell_use(core_client, addr).await != ShellUse::Untouched {
                    in_use = true;
                    break;
                }
            }
        }
        let tx_res = coordinator
            .apply_locked(
                guard,
                tab_id,
                MutationPolicy::UpsertIfNotDeleted,
                &tctx,
                |opt| {
                    if in_use
                        || opt.is_none()
                            && (has_live_children
                                || (!force_allow_active && live_summary.has_busy_pane))
                    {
                        return Err(DomainError::SessionBusy);
                    }
                    let init_opt = opt.is_none().then(|| {
                        let mut st = SessionAggregate::new_from_live(
                            tab_id,
                            &init_space_id,
                            now,
                            now,
                            live_summary.activity.clone(),
                            live_summary.max_turn,
                            false,
                            (!agent_kind.is_empty() && agent_kind != "shell")
                                .then_some(agent_kind.clone()),
                        );
                        let _ = apply_event(
                            &st,
                            SessionEvent::Rename {
                                title: Some(title.clone()),
                                synced_tab_name: None,
                            },
                            &tctx,
                        )
                        .map(|o| st = o.next);
                        st
                    });
                    Ok((
                        init_opt,
                        SessionEvent::Unload {
                            snapshot: final_snapshot.clone(),
                            force: force_allow_active,
                            live_activity: Some(live_summary.activity.clone()),
                            has_busy_pane: live_summary.has_busy_pane,
                            has_live_children,
                        },
                    ))
                },
            )
            .await;

        let applied = match tx_res {
            Ok(res) => res,
            Err(err) => {
                // Compensate docs.json cleanly if SQLite rejected or failed.
                let restore_root = prev_root_saved.clone();
                let tid_comp = bare_tab_id.clone();
                let _ = core_client
                    .update_herdr_app_doc(|existed, val| {
                        if !existed {
                            return Ok(((), false));
                        }
                        if let Some(spaces) = val.get_mut("spaces").and_then(|v| v.as_array_mut()) {
                            for sp in spaces.iter_mut() {
                                if let Some(tabs) =
                                    sp.get_mut("tabs").and_then(|v| v.as_array_mut())
                                {
                                    for tb in tabs.iter_mut() {
                                        let m = tb.get("id").and_then(|v| v.as_str()).is_some_and(
                                            |s| s == tab_id || normalize_tab_id(s) == tid_comp,
                                        );
                                        if m {
                                            tb["root"] = restore_root.clone();
                                            return Ok(((), true));
                                        }
                                    }
                                }
                            }
                        }
                        Ok(((), false))
                    })
                    .await;
                match err {
                    StoreMutationError::Domain(DomainError::SessionBusy)
                    | StoreMutationError::Domain(DomainError::SessionDeleted) => return Ok(None),
                    other => return Err(other.to_string()),
                }
            }
        };

        if !applied.changed || applied.seq.is_none() {
            return Ok(None);
        }

        // Step 3: Kill & reclaim terminals ONLY after both doc CAS and SQLite commit succeed.
        kill_and_rm_terminals(core_client, Some(&snap), &captured_tids).await;
        Ok(Some(applied))
    }
    .instrument(span)
    .await
}

fn check_core_disconnect_err(connected: bool, err: String) -> ResumeError {
    let low = err.to_ascii_lowercase();
    if !connected
        || low.contains("disconnected")
        || low.contains("eof")
        || low.contains("connection refused")
        || low.contains("no such file")
        || low.contains("broken pipe")
    {
        ResumeError::CoreDisconnected(err)
    } else {
        ResumeError::Internal(err)
    }
}

#[allow(clippy::too_many_arguments)]
pub async fn resume_local_session_locked(
    guard: &TabLockGuard,
    coordinator: &SessionCoordinator,
    core_client: &CoreClient,
    app_home: &Path,
    tab_id: &str,
    spec: CompoundResumeSpec,
) -> Result<ResumeOutcome, ResumeError> {
    debug_assert_eq!(guard.tab_id(), tab_id);
    let store = coordinator.store();
    validate_compound_resume_flags(
        spec.pin.then_some(true),
        None,
        false,
        spec.unarchive.then_some(false),
        spec.resume_if_unloaded,
    )
    .map_err(|e| ResumeError::InvalidInput(e.to_string()))?;

    let deleted_tabs = store
        .list_deleted_tabs()
        .map_err(|e| ResumeError::Internal(e.to_string()))?;
    if deleted_tabs.contains(tab_id) {
        return Err(ResumeError::Deleted);
    }

    let existing = store
        .get_session(tab_id)
        .map_err(|e| ResumeError::Internal(e.to_string()))?;
    let Some((ex, _)) = existing else {
        return Err(ResumeError::NotFound(format!(
            "session {} not found",
            tab_id
        )));
    };

    let snap = core_client.snapshot().await;
    if !snap.connected {
        return Err(ResumeError::CoreDisconnected(
            "herdr-core is disconnected".to_string(),
        ));
    }

    let now = now_ms();
    let doc_raw = core_client
        .doc_get_raw("herdr-app")
        .await
        .map_err(|e| check_core_disconnect_err(snap.connected, e))?;
    let doc_val = doc_raw.as_ref().map(|(v, _)| v);

    let mut tab_exists_in_doc = false;
    let mut doc_space_id = String::new();
    let mut doc_space_folder = String::new();
    let mut doc_space_name = String::new();
    let mut has_live_terminal_in_doc = false;
    let mut has_dormant_pane_in_doc = false;
    let mut doc_dormant_snap: Option<SessionSnapshot> = None;

    if let Some(val) = doc_val
        && let Some((sp_val, tb_val)) = find_tab_in_doc(val, tab_id)
    {
        tab_exists_in_doc = true;
        doc_space_id = sp_val
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        doc_space_folder = sp_val
            .get("folder")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        doc_space_name = sp_val
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let (live_t, dorm_p, dsnap, _) = inspect_doc_tab_panes(
            tb_val,
            &snap.terminals,
            tab_id,
            &doc_space_folder,
            ex.title(),
            now,
        );
        has_live_terminal_in_doc = live_t;
        has_dormant_pane_in_doc = dorm_p;
        doc_dormant_snap = dsnap;
    }

    let settings = store.get_settings_map().unwrap_or_default();
    let tctx = coordinator.transition_ctx(now);

    // Idempotent / already-live path: skip spawn/swap, STILL commit shelf ops + stale unloaded heal + settled sync.
    if tab_exists_in_doc
        && (has_live_terminal_in_doc
            || (spec.resume_if_unloaded == Some(true)
                && !has_dormant_pane_in_doc
                && !ex.is_dormant()))
    {
        let doc_sp_opt = (!doc_space_id.is_empty()).then_some(doc_space_id.clone());
        let applied = coordinator
            .apply_locked(guard, tab_id, MutationPolicy::ExistingOnly, &tctx, |_| {
                Ok((
                    None,
                    SessionEvent::SyncAlreadyLiveResume {
                        space_id: doc_sp_opt,
                        snooze_expired: spec.snooze_expired,
                        unarchive: spec.unarchive,
                        unsettle: spec.unsettle,
                        wake: spec.wake && !spec.snooze_expired,
                        pin: spec.pin,
                        has_live_term: has_live_terminal_in_doc,
                    },
                ))
            })
            .await
            .map_err(|e| ResumeError::Internal(e.to_string()))?;

        return Ok(ResumeOutcome {
            resumed: false,
            seq: applied.seq,
            #[cfg(test)]
            session: applied.aggregate,
            view: applied.view,
        });
    }

    if !tab_exists_in_doc && !ex.is_archived() && !spec.unarchive {
        return Err(ResumeError::NotFound(format!(
            "session {} is missing from herdr-app layout",
            tab_id
        )));
    }

    // Merge existing + doc dormant + client fallback snapshots cleanly, verifying paths & session files on disk.
    let home_str = clean_display_path(&home_dir());
    let first_merge = merge_resume_snapshot(
        tab_id,
        ex.snapshot(),
        doc_dormant_snap.as_ref(),
        ex.title(),
        &home_str,
        now,
        vec![],
    );
    let mut merged = merge_resume_snapshot(
        tab_id,
        Some(&first_merge),
        spec.fallback_snapshot.as_ref(),
        ex.title(),
        &home_str,
        now,
        vec![],
    );

    let candidate_sp_folder = if !doc_space_folder.is_empty() {
        doc_space_folder.clone()
    } else if let Some(val) = doc_val {
        val.get("spaces")
            .and_then(|v| v.as_array())
            .and_then(|arr| {
                arr.iter()
                    .find(|s| s.get("id").and_then(|v| v.as_str()) == Some(ex.space_id()))
            })
            .and_then(|s| s.get("folder").and_then(|v| v.as_str()))
            .unwrap_or("")
            .to_string()
    } else {
        String::new()
    };

    let scratch_base = settings
        .get("scratchBaseDir")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let mut merged_for_io = merged.clone();
    let cand_sp_c = candidate_sp_folder.clone();
    let home_c = home_str.clone();
    merged = tokio::task::spawn_blocking(move || {
        if merged_for_io.agent == "agy"
            && let Some(psid) = merged_for_io
                .pending_transcript_id
                .clone()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        {
            if psid == merged_for_io.transcript_id.trim() {
                merged_for_io.pending_transcript_id = None;
            } else {
                match resolve_agy_conversation_default(&psid) {
                    AgyConversationResolution::Root {
                        conversation_id, ..
                    }
                    | AgyConversationResolution::SubagentOfRoot {
                        root_id: conversation_id,
                        ..
                    } => {
                        merged_for_io.transcript_id = conversation_id;
                        merged_for_io.transcript_file.clear();
                        merged_for_io.transcript_file_exists = false;
                        merged_for_io.pending_transcript_id = None;
                    }
                    AgyConversationResolution::UnresolvedSubagent => {
                        merged_for_io.pending_transcript_id = None;
                    }
                    AgyConversationResolution::NotFound => {
                        merged_for_io.pending_transcript_id = Some(psid);
                    }
                }
            }
        }
        merged_for_io.transcript_file_exists = !merged_for_io.transcript_file.trim().is_empty()
            && expand_tilde_nonempty(&merged_for_io.transcript_file).is_some_and(|p| p.is_file());
        let is_valid_dir =
            |p: &str| !p.trim().is_empty() && expand_tilde_nonempty(p).is_some_and(|d| d.is_dir());
        if !is_valid_dir(&merged_for_io.cwd) {
            if is_valid_dir(&cand_sp_c) {
                merged_for_io.cwd = cand_sp_c.clone();
            } else if scratch_base.as_deref().is_some_and(is_valid_dir) {
                merged_for_io.cwd = scratch_base.unwrap();
            } else {
                merged_for_io.cwd = home_c.clone();
            }
        }
        for sec in &mut merged_for_io.secondary_panes {
            if sec.agent == "agy"
                && let Some(psid) = sec
                    .pending_transcript_id
                    .clone()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
            {
                if psid == sec.transcript_id.trim() {
                    sec.pending_transcript_id = None;
                } else {
                    match resolve_agy_conversation_default(&psid) {
                        AgyConversationResolution::Root {
                            conversation_id, ..
                        }
                        | AgyConversationResolution::SubagentOfRoot {
                            root_id: conversation_id,
                            ..
                        } => {
                            sec.transcript_id = conversation_id;
                            sec.transcript_file.clear();
                            sec.transcript_file_exists = false;
                            sec.pending_transcript_id = None;
                        }
                        AgyConversationResolution::UnresolvedSubagent => {
                            sec.pending_transcript_id = None;
                        }
                        AgyConversationResolution::NotFound => {
                            sec.pending_transcript_id = Some(psid);
                        }
                    }
                }
            }
            sec.transcript_file_exists = !sec.transcript_file.trim().is_empty()
                && expand_tilde_nonempty(&sec.transcript_file).is_some_and(|p| p.is_file());
            if !is_valid_dir(&sec.cwd) {
                sec.cwd = merged_for_io.cwd.clone();
            }
        }
        merged_for_io
    })
    .await
    .map_err(|e| ResumeError::Internal(e.to_string()))?;

    let target_space_folder = if !candidate_sp_folder.is_empty() {
        candidate_sp_folder.clone()
    } else if !merged.cwd.is_empty() {
        merged.cwd.clone()
    } else {
        home_str.clone()
    };
    let target_space_name = if !doc_space_name.is_empty() {
        doc_space_name.clone()
    } else if merged.is_scratch || is_scratch_folder(&target_space_folder, &settings) {
        "No project".to_string()
    } else {
        let projects = store.list_projects().unwrap_or_default();
        canonical_project_identity(&target_space_folder)
            .and_then(|(pk, _)| projects.get(&pk).map(|p| p.name.clone()))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                Path::new(&target_space_folder)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Workspace")
                    .to_string()
            })
    };
    let pre_space_id = if !doc_space_id.is_empty() {
        doc_space_id.clone()
    } else if let Some(val) = doc_val {
        let target_canon = canonical_folder_key(&target_space_folder);
        val.get("spaces")
            .and_then(|v| v.as_array())
            .and_then(|arr| {
                arr.iter().find(|s| {
                    s.get("id").and_then(|v| v.as_str()) == Some(ex.space_id())
                        || (target_canon.is_some()
                            && s.get("folder")
                                .and_then(|v| v.as_str())
                                .and_then(canonical_folder_key)
                                == target_canon)
                })
            })
            .and_then(|s| s.get("id").and_then(|v| v.as_str()))
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| random_hex_id("sp"))
    } else if !ex.space_id().is_empty() {
        ex.space_id().to_string()
    } else {
        random_hex_id("sp")
    };

    // Dry-run domain validation in memory BEFORE spawning external PTYs.
    apply_event(
        &ex,
        SessionEvent::CompoundResume {
            unsettle: spec.unsettle,
            unarchive: spec.unarchive,
            wake: spec.wake && !spec.snooze_expired,
            pin: spec.pin,
            preserve_woke: spec.snooze_expired,
            snooze_expired: spec.snooze_expired,
            space_id: Some(pre_space_id.clone()),
            fallback_snapshot: Some(merged.clone()),
            sync_resolved_snapshot: false,
            home_cwd: home_str.clone(),
            extra_panes: vec![],
        },
        &tctx,
    )
    .map_err(|e| ResumeError::InvalidInput(e.to_string()))?;

    // Build all pane slots (slot 0 = lead, slots 1.. = secondary_panes).
    let mut slot_snaps = vec![merged.clone()];
    for sec in &merged.secondary_panes {
        slot_snaps.push(SessionSnapshot {
            tab_id: normalize_tab_id(tab_id),
            agent: if sec.agent.is_empty() {
                "shell".to_string()
            } else {
                sec.agent.clone()
            },
            machine: None,
            transcript_id: sec.transcript_id.clone(),
            pending_transcript_id: sec.pending_transcript_id.clone(),
            transcript_file: sec.transcript_file.clone(),
            transcript_file_exists: sec.transcript_file_exists,
            cwd: sec.cwd.clone(),
            branch: sec.branch.clone(),
            is_scratch: merged.is_scratch,
            title: sec.title.clone(),
            preview_lines: vec![],
            captured_at: now,
            secondary_panes: vec![],
            pane_layout: None,
        });
    }

    // Stage 2: Spawn terminals (keep: true, rm: false) WITHOUT pre-attach herdr.space/herdr.tab
    // or sticky keep.agent labels so herdr-app never auto-adopts before doc CAS lands (F-11).
    let mut spawned_terms: Vec<(String, Option<String>)> = Vec::with_capacity(slot_snaps.len());
    let mut spawn_core_id: Option<String> = None;
    for slot_snap in &slot_snaps {
        let argv = build_resume_command(slot_snap, app_home);
        match core_client
            .terminal_run_with_core(
                TerminalRunOpts {
                    argv: Some(argv),
                    cwd: Some(slot_snap.cwd.clone()),
                    keep: true,
                    rm: false,
                    labels: BTreeMap::new(),
                    ..Default::default()
                },
                spawn_core_id.as_deref(),
            )
            .await
        {
            Ok((tid, conn_cid)) => {
                if spawn_core_id.is_none() {
                    spawn_core_id = conn_cid.clone();
                }
                spawned_terms.push((tid, conn_cid));
            }
            Err(e) => {
                let mut by_owner: BTreeMap<Option<String>, Vec<String>> = BTreeMap::new();
                for (tid, owner_cid) in &spawned_terms {
                    by_owner
                        .entry(owner_cid.clone())
                        .or_default()
                        .push(tid.clone());
                }
                for (owner_cid, tids) in by_owner {
                    let failed = kill_and_rm_terminals_returning_failed(
                        core_client,
                        None,
                        &tids,
                        owner_cid.as_deref(),
                    )
                    .await;
                    persist_deferred_orphan_cleanup(store, core_client, None, owner_cid, failed);
                }
                return Err(check_core_disconnect_err(
                    core_client.snapshot().await.connected,
                    e,
                ));
            }
        }
    }
    let spawned_tids: Vec<String> = spawned_terms.iter().map(|(tid, _)| tid.clone()).collect();

    // Stage 3: Atomically swap keep-dormant -> live panes (or recreate space+tab for F-06) via doc CAS.
    let layout_opt = merged.pane_layout.clone();
    let tid_bare = normalize_tab_id(tab_id);
    let mut prev_doc_root: Option<Value> = None;
    let mut recreated_tab = false;
    let mut recreated_space_id: Option<String> = None;
    let mut final_space_id = pre_space_id.clone();
    let mut stale_doc_tids: Vec<String> = Vec::new();
    let tab_title_for_create = if !ex.title().trim().is_empty() {
        ex.title().to_string()
    } else if !merged.title.trim().is_empty() {
        merged.title.clone()
    } else {
        target_space_name.clone()
    };

    let doc_res = core_client
        .update_herdr_app_doc_detailed(|_existed, val| {
            prev_doc_root = None;
            recreated_tab = false;
            recreated_space_id = None;
            stale_doc_tids.clear();

            if val.get("spaces").and_then(|v| v.as_array()).is_none() {
                val["spaces"] = json!([]);
            }
            let new_root = apply_pane_layout_to_tab(layout_opt.as_ref(), &spawned_tids);

            if let Some(spaces) = val.get_mut("spaces").and_then(|v| v.as_array_mut()) {
                for sp in spaces.iter_mut() {
                    let sp_id_here = sp
                        .get("id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let Some(tabs) = sp.get_mut("tabs").and_then(|v| v.as_array_mut()) else {
                        continue;
                    };
                    for tb in tabs.iter_mut() {
                        let m = tb
                            .get("id")
                            .and_then(|v| v.as_str())
                            .is_some_and(|s| s == tab_id || normalize_tab_id(s) == tid_bare);
                        if m {
                            let old_root = tb.get("root").cloned().unwrap_or(Value::Null);
                            collect_doc_terminal_ids(&old_root, &mut stale_doc_tids);
                            stale_doc_tids.retain(|t| !spawned_tids.contains(t));
                            let mut root_to_set = new_root;
                            if spawned_tids.len() == 1
                                && root_has_keep_dormant(&old_root)
                                && old_root.get("type").and_then(|v| v.as_str()) == Some("row")
                                && let Some(ch) = old_root
                                    .get("children")
                                    .and_then(|v| v.as_array())
                                    .filter(|a| a.len() == 1)
                            {
                                if let Some(old_row_id) = old_root
                                    .get("id")
                                    .and_then(|v| v.as_str())
                                    .filter(|s| !s.is_empty())
                                    && let Some(obj) = root_to_set.as_object_mut()
                                {
                                    obj.insert("id".into(), json!(old_row_id));
                                }
                                if let Some(old_block_id) = ch[0]
                                    .get("id")
                                    .and_then(|v| v.as_str())
                                    .filter(|s| !s.is_empty())
                                    && let Some(new_ch0) = root_to_set
                                        .get_mut("children")
                                        .and_then(|v| v.as_array_mut())
                                        .and_then(|a| a.first_mut())
                                        .and_then(|c| c.as_object_mut())
                                {
                                    new_ch0.insert("id".into(), json!(old_block_id));
                                }
                            }
                            prev_doc_root = Some(old_root);
                            tb["root"] = root_to_set;
                            if !sp_id_here.is_empty() {
                                final_space_id = sp_id_here;
                            }
                            return Ok(((), true));
                        }
                    }
                }
            }

            if !ex.is_archived() && !spec.unarchive {
                return Err(format!("tab {} vanished before resume CAS", tab_id));
            }
            match attach_tab_into_doc_or_recreate_space(
                val,
                tab_id,
                ex.space_id(),
                &pre_space_id,
                &target_space_folder,
                &target_space_name,
                merged.branch.as_deref(),
                &tab_title_for_create,
                new_root,
            ) {
                crate::domain::doc_canonical::AttachOutcome::AttachedChanged {
                    space_id,
                    created_space,
                    ..
                } => {
                    final_space_id = space_id.clone();
                    recreated_tab = true;
                    if created_space {
                        recreated_space_id = Some(space_id);
                    }
                    Ok(((), true))
                }
                crate::domain::doc_canonical::AttachOutcome::AttachedUnchanged {
                    space_id, ..
                } => {
                    final_space_id = space_id;
                    Ok(((), false))
                }
                crate::domain::doc_canonical::AttachOutcome::Conflict(reason) => Err(reason),
            }
        })
        .await;

    if let Err(e) = doc_res {
        cleanup_spawned_after_doc_update_err(store, core_client, tab_id, &spawned_terms, &e).await;
        return Err(check_core_disconnect_err(
            core_client.snapshot().await.connected,
            e.into_message(),
        ));
    }

    // Stamp herdr.space/herdr.tab labels AFTER doc CAS attaches the terminals cleanly.
    let reconciled_labels = build_terminal_spawn_labels(&final_space_id, tab_id);
    let mut cleared_primary_snap_pending = false;
    let mut cleared_sec_snap_pending = vec![false; merged.secondary_panes.len()];
    for (idx, tid) in spawned_tids.iter().enumerate() {
        let mut lbls = reconciled_labels.clone();
        let mut stamped_pending = false;
        if let Some(slot_snap) = slot_snaps.get(idx)
            && slot_snap.agent == "agy"
            && let Some(ref psid) = slot_snap.pending_transcript_id
        {
            let trimmed = psid.trim();
            if !trimmed.is_empty() && trimmed != slot_snap.transcript_id.trim() {
                lbls.insert("keep.pending_session_id".to_string(), trimmed.to_string());
                stamped_pending = true;
            }
        }
        if core_client.label_terminal(tid, lbls).await.is_ok() && stamped_pending {
            if idx == 0 {
                cleared_primary_snap_pending = true;
            } else if let Some(slot) = cleared_sec_snap_pending.get_mut(idx - 1) {
                *slot = true;
            }
        }
    }

    // Stage 4: Single SQLite TX committing shelf + space_id + Dormancy::Live + activity reset + grace reset.
    let final_sid_for_tx = final_space_id.clone();
    let mut merged_for_tx = merged.clone();
    if cleared_primary_snap_pending {
        merged_for_tx.pending_transcript_id = None;
    }
    for (sec, cleared) in merged_for_tx
        .secondary_panes
        .iter_mut()
        .zip(cleared_sec_snap_pending.iter())
    {
        if *cleared {
            sec.pending_transcript_id = None;
        }
    }
    let home_for_tx = home_str.clone();
    let tx_res = coordinator
        .apply_locked(guard, tab_id, MutationPolicy::ExistingOnly, &tctx, |_| {
            Ok((
                None,
                SessionEvent::CompoundResume {
                    unsettle: spec.unsettle,
                    unarchive: spec.unarchive,
                    wake: spec.wake && !spec.snooze_expired,
                    pin: spec.pin,
                    preserve_woke: spec.snooze_expired,
                    snooze_expired: spec.snooze_expired,
                    space_id: Some(final_sid_for_tx),
                    fallback_snapshot: Some(merged_for_tx),
                    sync_resolved_snapshot: true,
                    home_cwd: home_for_tx,
                    extra_panes: vec![],
                },
            ))
        })
        .await;

    let applied = match tx_res {
        Ok(res) => res,
        Err(e) => {
            // Compensation only if SQLite TX fails after doc CAS.
            let prev_root_c = prev_doc_root.clone();
            let rec_tab_c = recreated_tab;
            let rec_sp_c = recreated_space_id.clone();
            let tid_c = tid_bare.clone();
            let _ = core_client
                .update_herdr_app_doc(|existed, val| {
                    if !existed {
                        return Ok(((), false));
                    }
                    if rec_tab_c {
                        let Some(spaces) = val.get_mut("spaces").and_then(|v| v.as_array_mut())
                        else {
                            return Ok(((), false));
                        };
                        let mut changed = false;
                        spaces.retain_mut(|sp| {
                            let sp_id = sp
                                .get("id")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            if let Some(tabs) = sp.get_mut("tabs").and_then(|v| v.as_array_mut()) {
                                let before = tabs.len();
                                tabs.retain(|tb| {
                                    !tb.get("id").and_then(|v| v.as_str()).is_some_and(|s| {
                                        s == tab_id || normalize_tab_id(s) == tid_c
                                    })
                                });
                                if tabs.len() != before {
                                    changed = true;
                                }
                                if tabs.is_empty() && rec_sp_c.as_deref() == Some(sp_id.as_str()) {
                                    return false;
                                }
                            }
                            true
                        });
                        return Ok(((), changed));
                    }
                    if let Some(ref restore_root) = prev_root_c
                        && let Some(spaces) = val.get_mut("spaces").and_then(|v| v.as_array_mut())
                    {
                        for sp in spaces.iter_mut() {
                            if let Some(tabs) = sp.get_mut("tabs").and_then(|v| v.as_array_mut()) {
                                for tb in tabs.iter_mut() {
                                    let m =
                                        tb.get("id").and_then(|v| v.as_str()).is_some_and(|s| {
                                            s == tab_id || normalize_tab_id(s) == tid_c
                                        });
                                    if m {
                                        tb["root"] = restore_root.clone();
                                        return Ok(((), true));
                                    }
                                }
                            }
                        }
                    }
                    Ok(((), false))
                })
                .await;
            kill_and_rm_terminals(core_client, None, &spawned_tids).await;
            return Err(ResumeError::Internal(e.to_string()));
        }
    };

    // Clean up any stale orphan terminals left in prev_doc_root outside spawned_tids.
    for old_tid in stale_doc_tids {
        let finished = snap
            .terminals
            .get(&old_tid)
            .is_none_or(|t| t.term_state == "finished");
        if finished {
            let _ = core_client.rm_terminal(&old_tid).await;
        }
    }

    Ok(ResumeOutcome {
        resumed: true,
        seq: applied.seq,
        #[cfg(test)]
        session: applied.aggregate,
        view: applied.view,
    })
}

/// Whether a terminal of the session `tab_id` runs, listed in the layout or not. An adopted terminal
/// is older than its session; a newer one with the same address belongs to another Core.
fn session_still_runs(snap: &CoreSnapshot, tab_id: &str, created_at: i64) -> bool {
    let adopted = tab_id.strip_prefix(ADOPTED_TAB_PREFIX);
    snap.terminals.values().any(|t| {
        t.term_state != "finished"
            && if adopted == Some(t.address.as_str()) {
                t.created_ms.is_some_and(|ms| ms <= created_at)
            } else {
                t.labels.get("herdr.tab").is_some_and(|l| l == tab_id)
            }
    })
}

/// [`Store::observe_layout`] for the document of `snap`, `None` while it is not known.
fn observe_layout(store: &Store, snap: &CoreSnapshot) -> Option<LayoutSurvey> {
    let doc = snap
        .doc_revision()
        .filter(|_| snap.connected && snap.doc_loaded)?;
    let known_to_core: HashSet<&str> = snap
        .panes
        .iter()
        .filter(|p| {
            matches!(p.mod_name.as_deref(), Some("keep-dormant" | "t3-dormant"))
                || (snap.terminals_loaded
                    && p.terminal
                        .as_ref()
                        .is_some_and(|t| snap.terminals.contains_key(t)))
        })
        .map(|p| p.tab.as_str())
        .collect();
    let listed = snap
        .spaces
        .iter()
        .filter(|sp| sp.machine.is_none())
        .flat_map(|sp| &sp.tabs)
        .map(|t| (t.id.as_str(), known_to_core.contains(t.id.as_str())))
        .collect();
    store
        .observe_layout(doc, &listed, |tab_id, created_at| {
            session_still_runs(snap, tab_id, created_at)
        })
        .inspect_err(|error| tracing::warn!(%error, "could not record the layout"))
        .ok()
}

/// Archives the session of a tab whose layout is gone, so it can be restored into the current one.
/// The terminals are gone too, so an awake session gets a snapshot of what its row says. A session
/// without a conversation or a snapshot has nothing to restore and is removed; this returns `None`.
async fn archive_lost_session_locked(
    guard: &TabLockGuard,
    coordinator: &SessionCoordinator,
    doc: DocRevision<'_>,
) -> Result<Option<SessionAggregate>, StoreMutationError> {
    let tab_id = guard.tab_id();
    let Some((sess, _)) = coordinator.store().get_session(tab_id)? else {
        return Ok(None);
    };
    let has_conversation = sess.transcript_id().is_some() || sess.transcript_file().is_some();
    if !has_conversation && sess.snapshot().is_none() {
        coordinator
            .delete_closed_session_locked(guard, tab_id, doc)
            .await?;
        return Ok(None);
    }
    let tctx = coordinator.transition_ctx(now_ms());
    if !sess.is_dormant() {
        // A stored snapshot is from an earlier sleep, possibly of another conversation.
        let mut snapshot = sess
            .snapshot()
            .filter(|_| !has_conversation)
            .cloned()
            .unwrap_or_default();
        if has_conversation {
            let transcript_file = sess.transcript_file().unwrap_or("").to_string();
            let probed = transcript_file.clone();
            let transcript_cwd = tokio::task::spawn_blocking(move || read_transcript_cwd(&probed))
                .await
                .ok()
                .flatten();
            snapshot = SessionSnapshot {
                tab_id: tab_id.to_string(),
                agent: sess
                    .live_agent()
                    .or(sess.last_known_agent())
                    .unwrap_or("shell")
                    .to_string(),
                transcript_id: sess.transcript_id().unwrap_or("").to_string(),
                transcript_file,
                cwd: transcript_cwd.unwrap_or_else(|| sess.workspace_folder().to_string()),
                title: sess.title().to_string(),
                captured_at: tctx.now_ms,
                ..Default::default()
            };
        }
        coordinator
            .apply_locked(guard, tab_id, MutationPolicy::ExistingOnly, &tctx, |_| {
                Ok((
                    None,
                    SessionEvent::RestoreDormant {
                        space_id: None,
                        unarchive: false,
                        snapshot,
                        ensure_dormant: false,
                    },
                ))
            })
            .await?;
    }
    let applied = coordinator
        .apply_locked(guard, tab_id, MutationPolicy::ExistingOnly, &tctx, |_| {
            Ok((
                None,
                SessionEvent::Archive {
                    archived: true,
                    live_activity: Some(ActivityState::Idle),
                    has_busy_pane: false,
                    has_live_children: false,
                },
            ))
        })
        .await?;
    if tab_id.starts_with(ADOPTED_TAB_PREFIX) {
        return Ok(give_new_id_locked(guard, coordinator).await?);
    }
    Ok(Some(applied.aggregate))
}

/// Frees the tab id of a session for another terminal with the same address.
async fn give_new_id_locked(
    guard: &TabLockGuard,
    coordinator: &SessionCoordinator,
) -> Result<Option<SessionAggregate>, StoreError> {
    let new_id = format!("tb{}", hex::encode(rand::random::<[u8; 16]>()));
    coordinator.rename_session_locked(guard, &new_id).await
}

pub async fn restore_closed_tab_dormant_locked(
    guard: &TabLockGuard,
    coordinator: &SessionCoordinator,
    core_client: &CoreClient,
    tab_id: &str,
) -> Result<(SessionAggregate, SessionView, Option<i64>), ResumeError> {
    debug_assert_eq!(guard.tab_id(), tab_id);
    let store = coordinator.store();
    let deleted_tabs = store
        .list_deleted_tabs()
        .map_err(|e| ResumeError::Internal(e.to_string()))?;
    if deleted_tabs.contains(tab_id) {
        return Err(ResumeError::Deleted);
    }
    let Some((ex, _)) = store
        .get_session(tab_id)
        .map_err(|e| ResumeError::Internal(e.to_string()))?
    else {
        return Err(ResumeError::NotFound(format!(
            "session {} not found",
            tab_id
        )));
    };
    let snap = core_client.snapshot().await;
    if !snap.connected {
        return Err(ResumeError::CoreDisconnected(
            "herdr-core is disconnected".to_string(),
        ));
    }
    let now = now_ms();
    let settings = store.get_settings_map().unwrap_or_default();
    let home_str = clean_display_path(&home_dir());
    let mut dormant_snap = merge_resume_snapshot(
        tab_id,
        ex.snapshot(),
        None,
        ex.title(),
        &home_str,
        now,
        vec![],
    );
    dormant_snap.tab_id = normalize_tab_id(tab_id);
    dormant_snap.machine = None;
    let scratch_base = settings
        .get("scratchBaseDir")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let home_c = home_str.clone();
    dormant_snap = tokio::task::spawn_blocking(move || {
        dormant_snap.transcript_file_exists = !dormant_snap.transcript_file.trim().is_empty()
            && expand_tilde_nonempty(&dormant_snap.transcript_file).is_some_and(|p| p.is_file());
        let is_valid_dir =
            |p: &str| !p.trim().is_empty() && expand_tilde_nonempty(p).is_some_and(|d| d.is_dir());
        if !is_valid_dir(&dormant_snap.cwd) {
            if scratch_base.as_deref().is_some_and(is_valid_dir) {
                dormant_snap.cwd = scratch_base.unwrap();
            } else {
                dormant_snap.cwd = home_c;
            }
        }
        dormant_snap
    })
    .await
    .map_err(|e| ResumeError::Internal(e.to_string()))?;

    let sp_folder = dormant_snap.cwd.clone();
    let sp_name = if dormant_snap.is_scratch || is_scratch_folder(&sp_folder, &settings) {
        "No project".to_string()
    } else {
        let projects = store.list_projects().unwrap_or_default();
        canonical_project_identity(&sp_folder)
            .and_then(|(pk, _)| projects.get(&pk).map(|p| p.name.clone()))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| {
                Path::new(&sp_folder)
                    .file_name()
                    .and_then(|n| n.to_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Workspace")
                    .to_string()
            })
    };
    let snap_val =
        serde_json::to_value(&dormant_snap).map_err(|e| ResumeError::Internal(e.to_string()))?;
    let root_val = build_keep_dormant_root(tab_id, snap_val, None, None);
    let tab_title = if !ex.title().trim().is_empty() {
        ex.title().to_string()
    } else if !dormant_snap.title.trim().is_empty() {
        dormant_snap.title.clone()
    } else {
        sp_name.clone()
    };

    let mut final_space_id = ex.space_id().to_string();
    let mut inserted_new = false;
    let mut created_sp_id: Option<String> = None;
    let tid_bare = normalize_tab_id(tab_id);
    let doc_res = core_client
        .update_herdr_app_doc_detailed(|_existed, val| {
            inserted_new = false;
            created_sp_id = None;
            if let Some((sp_val, _)) = find_tab_in_doc(val, tab_id) {
                final_space_id = sp_val
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                return Ok(((), false));
            }
            match attach_tab_into_doc_or_recreate_space(
                val,
                tab_id,
                ex.space_id(),
                "",
                &sp_folder,
                &sp_name,
                dormant_snap.branch.as_deref(),
                &tab_title,
                root_val.clone(),
            ) {
                crate::domain::doc_canonical::AttachOutcome::AttachedChanged {
                    space_id,
                    created_space,
                    ..
                } => {
                    final_space_id = space_id.clone();
                    inserted_new = true;
                    if created_space {
                        created_sp_id = Some(space_id);
                    }
                    Ok(((), true))
                }
                crate::domain::doc_canonical::AttachOutcome::AttachedUnchanged {
                    space_id, ..
                } => {
                    final_space_id = space_id;
                    Ok(((), false))
                }
                crate::domain::doc_canonical::AttachOutcome::Conflict(reason) => Err(reason),
            }
        })
        .await;
    if let Err(e) = doc_res {
        return Err(check_core_disconnect_err(
            core_client.snapshot().await.connected,
            e.into_message(),
        ));
    }

    let tctx = coordinator.transition_ctx(now);
    let fsid_tx = final_space_id.clone();
    let ds_tx = dormant_snap.clone();
    let tx_res = coordinator
        .apply_locked(guard, tab_id, MutationPolicy::ExistingOnly, &tctx, |_| {
            Ok((
                None,
                SessionEvent::RestoreDormant {
                    space_id: (!fsid_tx.is_empty()).then_some(fsid_tx),
                    unarchive: true,
                    snapshot: ds_tx,
                    ensure_dormant: inserted_new,
                },
            ))
        })
        .await;

    match tx_res {
        Ok(applied) => Ok((applied.aggregate, applied.view, applied.seq)),
        Err(e) => {
            if inserted_new {
                let _ = core_client
                    .update_herdr_app_doc(|existed, val| {
                        if !existed {
                            return Ok(((), false));
                        }
                        let Some(spaces) = val.get_mut("spaces").and_then(|v| v.as_array_mut())
                        else {
                            return Ok(((), false));
                        };
                        let mut ch = false;
                        spaces.retain_mut(|sp| {
                            let sp_id = sp
                                .get("id")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .to_string();
                            if let Some(tabs) = sp.get_mut("tabs").and_then(|v| v.as_array_mut()) {
                                let b = tabs.len();
                                tabs.retain(|tb| {
                                    !tb.get("id").and_then(|v| v.as_str()).is_some_and(|s| {
                                        s == tab_id || normalize_tab_id(s) == tid_bare
                                    })
                                });
                                if tabs.len() != b {
                                    ch = true;
                                }
                                if tabs.is_empty()
                                    && created_sp_id.as_deref() == Some(sp_id.as_str())
                                {
                                    return false;
                                }
                            }
                            true
                        });
                        Ok(((), ch))
                    })
                    .await;
            }
            Err(ResumeError::Internal(e.to_string()))
        }
    }
}

pub async fn delete_local_session_locked(
    guard: &TabLockGuard,
    coordinator: &SessionCoordinator,
    core_client: &CoreClient,
    tab_id: &str,
    force_tombstone: bool,
) -> Result<DeleteOutcome, DeleteSessionError> {
    debug_assert_eq!(guard.tab_id(), tab_id);
    let store = coordinator.store();
    let snap = core_client.snapshot().await;
    let existing = store
        .get_session(tab_id)
        .map_err(|e| DeleteSessionError::Internal(e.to_string()))?;

    if !snap.connected {
        if existing.as_ref().is_some_and(|(m, _)| !m.is_archived()) {
            return Err(DeleteSessionError::CoreDisconnected(
                "herdr-core is disconnected; cannot remove active session from workspace".into(),
            ));
        }
        let seq = coordinator
            .delete_session_locked(guard, tab_id, force_tombstone)
            .await
            .map_err(|e| DeleteSessionError::Internal(e.to_string()))?;
        return Ok(DeleteOutcome {
            deleted: seq.is_some(),
            seq,
            killed_terminals: Vec::new(),
        });
    }

    let mut tids_to_kill: Vec<String> = snap
        .panes
        .iter()
        .filter(|p| p.tab == tab_id)
        .filter_map(|p| p.terminal.clone())
        .collect();
    let tid_bare = normalize_tab_id(tab_id);

    core_client
        .update_herdr_app_doc(|existed, val| {
            if !existed {
                return Ok(((), false));
            }
            let Some(spaces) = val.get_mut("spaces").and_then(|v| v.as_array_mut()) else {
                return Ok(((), false));
            };
            let mut removed_any = false;
            let mut removed_space_id: Option<String> = None;
            spaces.retain_mut(|sp| {
                let sp_id = sp
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let Some(tabs) = sp.get_mut("tabs").and_then(|v| v.as_array_mut()) else {
                    return true;
                };
                let mut sp_changed = false;
                tabs.retain(|tb| {
                    let m = tb
                        .get("id")
                        .and_then(|v| v.as_str())
                        .is_some_and(|s| s == tab_id || normalize_tab_id(s) == tid_bare);
                    if m {
                        if let Some(root) = tb.get("root") {
                            collect_doc_terminal_ids(root, &mut tids_to_kill);
                        }
                        sp_changed = true;
                        removed_any = true;
                        false
                    } else {
                        true
                    }
                });
                if sp_changed && tabs.is_empty() {
                    removed_space_id = Some(sp_id);
                    return false;
                }
                true
            });
            if removed_any {
                scrub_doc_after_tab_removed(val, tab_id, removed_space_id.as_deref());
            }
            Ok(((), removed_any))
        })
        .await
        .map_err(DeleteSessionError::Internal)?;

    for child_tid in descendant_terminals_in_snapshot(&snap, tab_id) {
        if !tids_to_kill.iter().any(|t| t == &child_tid) {
            tids_to_kill.push(child_tid);
        }
    }

    let seq = coordinator
        .delete_session_locked(guard, tab_id, force_tombstone)
        .await
        .map_err(|e| DeleteSessionError::Internal(e.to_string()))?;

    let mut detach_labels = BTreeMap::new();
    detach_labels.insert("herdr.space".to_string(), String::new());
    detach_labels.insert("herdr.tab".to_string(), String::new());
    for tid in &tids_to_kill {
        let _ = core_client.label_terminal(tid, detach_labels.clone()).await;
    }

    kill_and_rm_terminals(core_client, Some(&snap), &tids_to_kill).await;

    Ok(DeleteOutcome {
        deleted: seq.is_some(),
        seq,
        killed_terminals: tids_to_kill,
    })
}

fn is_local_child_terminal_for_git_refresh(term: &CoreTerminal) -> bool {
    term.parent.is_some() && !term.address.contains('/')
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::session::StoredSessionRow;
    use std::sync::Arc;

    #[test]
    fn child_terminal_git_refresh_skips_remote_peer_addresses() {
        let local_child = CoreTerminal {
            address: "t-child".into(),
            parent: Some("t-parent".into()),
            cwd: "/Users/me/repo".into(),
            ..Default::default()
        };
        let remote_child = CoreTerminal {
            address: "mbp/t-child".into(),
            parent: Some("mbp/t-parent".into()),
            cwd: "/Users/remote/repo".into(),
            ..Default::default()
        };
        let local_root = CoreTerminal {
            address: "t-root".into(),
            parent: None,
            cwd: "/Users/me/repo".into(),
            ..Default::default()
        };
        assert!(is_local_child_terminal_for_git_refresh(&local_child));
        assert!(!is_local_child_terminal_for_git_refresh(&remote_child));
        assert!(!is_local_child_terminal_for_git_refresh(&local_root));
    }

    fn make_coord(
        store: &Arc<Store>,
        events: &EventBus,
        tab_locks: &Arc<TabLockRegistry>,
    ) -> SessionCoordinator {
        SessionCoordinator::new(
            "core-test",
            Arc::clone(store),
            Arc::clone(tab_locks),
            Arc::new(tokio::sync::RwLock::new(LiveTerminalForest::default())),
            Some(events.clone()),
        )
    }

    fn seed_row(id: &str, now_ms: i64) -> StoredSessionRow {
        let mut r = SessionAggregate::new_default(id, now_ms).to_persisted_row();
        r.space_id = "sp1".into();
        r.title = id.into();
        r.title_source = "manual".into();
        r
    }

    #[test]
    fn a_second_prompt_shows_that_a_shell_was_used() {
        for (screen, used) in [
            ("", false),
            ("[me@pc proj]$ \n\n", false),
            ("Welcome\nto pc\n[me@pc proj]$ ", false),
            ("[me@pc proj]$ ls\na b\n[me@pc proj]$ ", true),
            ("[me@pc proj]$ cd a\n[me@pc a]$ ", true),
            // The time on the left, a prompt of two lines, and text on the right.
            ("10:20:59 proj $ ls\n10:21:07 proj $ ", true),
            ("proj on main\n❯ ls\na\n\nproj on main took 3s\n❯ ", true),
            ("➜ proj git:(main)      10:20\n", false),
            (
                "➜ proj git:(main) ls   10:20\na\n➜ proj git:(main) ✗   10:21\n",
                true,
            ),
            // Core showed the last screen of the lost program first.
            (
                "[me@pc proj]$ claude\nhi\n-- the program above ended; this is a new shell --\n[me@pc proj]$ ",
                false,
            ),
        ] {
            assert_eq!(screen_shows_used_shell(screen), used, "{screen:?}");
        }
    }

    #[test]
    fn conversation_of_a_terminal_without_a_tab_is_claimed_while_it_runs() {
        let child = |address: &str, state: &str| CoreTerminal {
            address: address.into(),
            term_state: state.into(),
            labels: BTreeMap::from([("keep.session_id".to_string(), format!("sid-{address}"))]),
            ..Default::default()
        };
        let snap = CoreSnapshot {
            terminals: [child("t-run", "live"), child("t-end", "finished")]
                .into_iter()
                .map(|t| (t.address.clone(), t))
                .collect(),
            ..Default::default()
        };
        let claimed = collect_claimed_sessions(&snap, &BTreeMap::new());
        let filter = build_discovery_filter_for_tab("tb", None, None, None, &claimed);
        assert_eq!(
            filter.exclude_session_ids,
            BTreeSet::from(["sid-t-run".to_string()])
        );
    }

    #[test]
    fn detect_turn_starts_tracks_each_terminal() {
        let pane = |id: &str, addr: &str| CorePane {
            pane: id.into(),
            tab: "tab".into(),
            terminal: Some(addr.into()),
            ..Default::default()
        };
        let term = |status: &str, turn: i64| CoreTerminal {
            status: status.into(),
            term_state: "live".into(),
            turn,
            created_ms: Some(1),
            ..Default::default()
        };
        let (pa, pb) = (pane("pa", "ta"), pane("pb", "tb"));
        let panes = [&pa, &pb];
        let mut obs = HashMap::new();
        // These terminals predate observation (created_ms 1 < 10), like after a daemon restart.
        const SINCE: i64 = 10;
        let terms = |a: CoreTerminal, b: CoreTerminal| {
            BTreeMap::from([("ta".to_string(), a), ("tb".to_string(), b)])
        };
        // Detects, then records the observations as a committed thread update would.
        let mut step = |a: CoreTerminal, b: CoreTerminal| {
            let (started, next) = detect_turn_starts(&panes, &terms(a, b), &obs, SINCE);
            obs.extend(next);
            started
        };

        // First sighting only sets the baseline, even mid-run.
        assert!(!step(term("completed", 4), term("idle", 0)));
        // A prompt after a finished turn counts as soon as the run starts.
        assert!(step(term("working", 4), term("idle", 0)));
        // The same run continuing, or pausing for approval and resuming, is not a new turn.
        assert!(!step(term("working", 4), term("idle", 0)));
        assert!(!step(term("pending_approval", 4), term("idle", 0)));
        assert!(!step(term("working", 4), term("idle", 0)));
        // A freshly started agent going working (session restore) is not a turn yet...
        assert!(!step(term("pending_approval", 4), term("working", 0)));
        // ...but its turn counter moving is, even while pane A outranks it as blocked.
        assert!(step(term("pending_approval", 4), term("completed", 1)));
        // After that, pane B's next run counts immediately...
        assert!(!step(term("pending_approval", 4), term("idle", 1)));
        assert!(step(term("pending_approval", 4), term("working", 1)));
        // ...and the counter bump herdr-core reports when that run completes is the same run.
        assert!(!step(term("pending_approval", 4), term("completed", 2)));
        // Finished terminals are ignored.
        let mut done = term("working", 9);
        done.term_state = "finished".into();
        assert!(!step(done, term("completed", 2)));

        // A terminal restarted at the same address starts a fresh baseline, whether the restart
        // shows as a new creation time or as a turn counter that went backwards.
        let mut restarted = term("working", 2);
        restarted.created_ms = Some(2);
        assert!(!step(term("completed", 4), restarted));
        assert!(!step(term("completed", 4), term("idle", 2)));
        assert!(!step(term("completed", 4), term("working", 0)));
        // At turn 0 a run in progress is the first prompt, so its completion counts even when the
        // prompt began before the first sample.
        assert!(step(term("completed", 4), term("completed", 1)));

        // Two runs completing between samples: the second one counts even though the first was
        // already counted at its working edge.
        assert!(step(term("working", 4), term("completed", 1)));
        assert!(step(term("completed", 6), term("completed", 1)));

        // A run already going at turn > 0 when first seen (daemon restart) is not counted again
        // when it completes.
        let (_, seen) = detect_turn_starts(
            &panes,
            &terms(term("working", 5), term("idle", 1)),
            &HashMap::new(),
            SINCE,
        );
        let seen: HashMap<_, _> = seen.into_iter().collect();
        let completed = terms(term("completed", 6), term("idle", 1));
        assert!(!detect_turn_starts(&panes, &completed, &seen, SINCE).0);

        // A terminal created while observing (restored after a snooze) is compared with its
        // creation state, so a first prompt that completed before the first sample still counts,
        // while a resumed session that is merely idle or restoring does not.
        let fresh = |status: &str, turn: i64| CoreTerminal {
            created_ms: Some(SINCE + 5),
            ..term(status, turn)
        };
        let first = |t: CoreTerminal| {
            detect_turn_starts(
                &panes[1..],
                &terms(term("idle", 1), t),
                &HashMap::new(),
                SINCE,
            )
            .0
        };
        assert!(first(fresh("completed", 1)));
        assert!(!first(fresh("idle", 0)));
        assert!(!first(fresh("working", 0)));

        // Until the observations are recorded, the same edge is reported again.
        let edge = terms(term("working", 6), term("completed", 1));
        assert!(detect_turn_starts(&panes, &edge, &obs, SINCE).0);
        assert!(detect_turn_starts(&panes, &edge, &obs, SINCE).0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn project_alias_keeps_nested_workspace_thread_grouped() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().canonicalize().unwrap().join("repo");
        std::fs::create_dir(&repo).unwrap();
        assert!(
            std::process::Command::new("git")
                .args(["init", "-q", "-b", "main"])
                .current_dir(&repo)
                .status()
                .unwrap()
                .success()
        );
        let old = repo.join("old");
        let new = repo.join("new");
        std::fs::create_dir(&old).unwrap();
        let (mock, core) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({
                "spaces": [{
                    "id": "sp1",
                    "name": "Workspace",
                    "folder": old,
                    "tabs": [{
                        "id": "tb1",
                        "name": "Saved thread",
                        "root": { "id": "p1", "type": "block", "content": { "terminal": "t-shell" } }
                    }]
                }]
            }),
            vec![
                json!({ "address": "t-shell", "cwd": old, "status": "idle", "term_state": "live" }),
            ],
        );
        core.refresh_all().await.unwrap();
        let store = std::sync::Arc::new(Store::open_in_memory().unwrap());
        let events = EventBus::new(64);
        let worker = GitPrWorker::new(
            store.clone(),
            events.clone(),
            std::sync::Arc::new(|| "test".into()),
        );
        let locks = Arc::new(TabLockRegistry::new());
        let mut state = ReconcileState::default();
        for renamed in [false, true] {
            if renamed {
                std::fs::rename(&old, &new).unwrap();
                std::os::unix::fs::symlink(&new, &old).unwrap();
            }
            reconcile_local_once(
                &store,
                &core,
                &worker,
                &events,
                "test",
                dir.path(),
                true,
                &locks,
                &mut state,
            )
            .await;
            let folder = if renamed { &new } else { &old };
            let projects = store.list_projects().unwrap();
            assert_eq!(projects.len(), 1);
            assert_eq!(
                projects.values().next().unwrap().folder,
                folder.to_string_lossy()
            );
            let layout_git = store.get_git_cache(old.to_str().unwrap()).unwrap().unwrap();
            let project_git = store
                .get_git_cache(folder.to_str().unwrap())
                .unwrap()
                .unwrap();
            assert_eq!(layout_git.root, repo.to_string_lossy());
            assert_eq!(
                layout_git.canonical_cwd.as_deref(),
                renamed.then(|| new.to_str().unwrap()),
            );
            assert_eq!(project_git.common_dir, layout_git.common_dir);
            assert_eq!(
                store.get_session("tb1").unwrap().unwrap().0.space_id(),
                "sp1"
            );
        }
        drop(mock);
    }

    #[cfg(unix)]
    #[test]
    fn omp_resume_loads_the_hook_extension_only_when_installed() {
        let app_home = tempfile::TempDir::new().unwrap();
        let mut snap = SessionSnapshot {
            agent: "omp".into(),
            cwd: "/tmp".into(),
            transcript_file: "/s/a.jsonl".into(),
            transcript_file_exists: true,
            ..Default::default()
        };
        let agent_args = |snap: &SessionSnapshot| {
            let argv = build_resume_command(snap, app_home.path());
            let bin = argv
                .iter()
                .rposition(|a| a == "omp" || a.ends_with("/omp"))
                .expect("omp is launched");
            argv[bin + 1..].to_vec()
        };
        assert_eq!(agent_args(&snap), ["--resume=/s/a.jsonl"]);

        let extension = app_home.path().join("git/herdr-keep-omp.ts");
        std::fs::create_dir(app_home.path().join("git")).unwrap();
        std::fs::write(&extension, "").unwrap();
        let extension = extension.to_str().unwrap();
        assert_eq!(agent_args(&snap), ["-e", extension, "--resume=/s/a.jsonl"]);
        snap.transcript_file_exists = false;
        assert_eq!(agent_args(&snap), ["-e", extension]);
    }

    #[test]
    fn windows_resume_argv_quotes_single_quotes_safely() {
        let argv = build_windows_resume_argv(
            r"C:\Users\O'Malley\repo",
            Some(vec![
                "claude".into(),
                "--plugin-dir".into(),
                r"C:\Users\O'Malley\.config\herdr-app\agent-hooks\claude-plugin".into(),
            ]),
        );
        assert_eq!(argv[0], "powershell.exe");
        assert_eq!(argv[1], "-NoLogo");
        assert_eq!(argv[2], "-NoExit");
        assert_eq!(argv[3], "-Command");
        assert!(argv[4].contains("Set-Location -LiteralPath 'C:\\Users\\O''Malley\\repo'"));
        assert!(argv[4].contains("& 'claude' '--plugin-dir' 'C:\\Users\\O''Malley\\.config\\herdr-app\\agent-hooks\\claude-plugin'"));

        let shell_only = build_windows_resume_argv(r"C:\work", None);
        assert_eq!(
            shell_only[4],
            "Set-Location -LiteralPath 'C:\\work' -ErrorAction SilentlyContinue"
        );
    }

    #[test]
    fn pick_highest_status_detects_agy_from_app_foreground_or_t3_label() {
        let mk_pane = |addr: &str| CorePane {
            pane: format!("p-{addr}"),
            tab: "tb1".into(),
            space: "sp1".into(),
            terminal: Some(addr.into()),
            cwd: "/tmp/repo".into(),
            ..Default::default()
        };
        let tab = CoreTab {
            id: "tb1".into(),
            space_id: "sp1".into(),
            index: 1,
            ..Default::default()
        };

        // 1. status.app = "antigravity"
        let p1 = mk_pane("t1");
        let mut terms1 = BTreeMap::new();
        terms1.insert(
            "t1".into(),
            CoreTerminal {
                address: "t1".into(),
                app: "antigravity".into(),
                status: "working".into(),
                ..Default::default()
            },
        );
        let s1 = evaluate_tab_live(&[&p1], &terms1, &tab, 1000);
        assert_eq!(s1.best_agent.as_deref(), Some("agy"));

        // 2. foreground.name -> program = "agy", alongside a preceding shell pane
        let p_sh = mk_pane("t_sh");
        let p2 = mk_pane("t2");
        let mut terms2 = BTreeMap::new();
        terms2.insert(
            "t_sh".into(),
            CoreTerminal {
                address: "t_sh".into(),
                program: "zsh".into(),
                ..Default::default()
            },
        );
        terms2.insert(
            "t2".into(),
            CoreTerminal {
                address: "t2".into(),
                program: "agy".into(),
                ..Default::default()
            },
        );
        let s2 = evaluate_tab_live(&[&p_sh, &p2], &terms2, &tab, 1000);
        assert_eq!(s2.best_agent.as_deref(), Some("agy"));

        // 3. legacy t3.agent = "agy" label
        let p3 = mk_pane("t3");
        let mut labels = BTreeMap::new();
        labels.insert("t3.agent".into(), "agy".into());
        labels.insert("t3.session_id".into(), "sid-t3".into());
        let mut terms3 = BTreeMap::new();
        terms3.insert(
            "t3".into(),
            CoreTerminal {
                address: "t3".into(),
                labels,
                ..Default::default()
            },
        );
        let s3 = evaluate_tab_live(&[&p3], &terms3, &tab, 1000);
        assert_eq!(s3.best_agent.as_deref(), Some("agy"));

        // 4. Multi-pane Working + Failed ranks failed above working while preserving has_working_pane
        let mut p_work = mk_pane("t-w");
        p_work.terminal = Some("t-w".into());
        let mut p_fail = mk_pane("t-f");
        p_fail.terminal = Some("t-f".into());
        let mut terms4 = BTreeMap::new();
        terms4.insert(
            "t-w".into(),
            CoreTerminal {
                address: "t-w".into(),
                status: "working".into(),
                has_live_agent_status: true,
                term_state: "live".into(),
                ..Default::default()
            },
        );
        terms4.insert(
            "t-f".into(),
            CoreTerminal {
                address: "t-f".into(),
                status: "failed".into(),
                exit_code: Some(1),
                term_state: "finished".into(),
                ..Default::default()
            },
        );
        let s4 = evaluate_tab_live(&[&p_work, &p_fail], &terms4, &tab, 1000);
        assert_eq!(s4.status, "failed");
        assert!(s4.has_working_pane);

        // sid change resets 15s throttle immediately
        let mut state = ReconcileState::default();
        let mut pending = Vec::new();
        let empty_claims = HashMap::new();
        maybe_enqueue_title_probe(
            "tb1",
            &[&p3],
            &terms3,
            "/tmp/repo",
            None,
            "auto",
            "ignored for agy",
            Some("agy"),
            "idle",
            0,
            100_000,
            &empty_claims,
            0,
            0,
            100_000,
            &mut state,
            &mut pending,
        );
        assert_eq!(pending.len(), 1);
        pending.clear();
        // Same sid within 15s is throttled
        maybe_enqueue_title_probe(
            "tb1",
            &[&p3],
            &terms3,
            "/tmp/repo",
            None,
            "auto",
            "ignored for agy",
            Some("agy"),
            "idle",
            0,
            100_000,
            &empty_claims,
            0,
            0,
            101_000,
            &mut state,
            &mut pending,
        );
        assert_eq!(pending.len(), 0);
        // Updating keep.session_id triggers immediate re-probe
        terms3
            .get_mut("t3")
            .unwrap()
            .labels
            .insert("keep.session_id".into(), "sid-new".into());
        maybe_enqueue_title_probe(
            "tb1",
            &[&p3],
            &terms3,
            "/tmp/repo",
            None,
            "auto",
            "ignored for agy",
            Some("agy"),
            "idle",
            0,
            100_000,
            &empty_claims,
            0,
            0,
            101_500,
            &mut state,
            &mut pending,
        );
        assert_eq!(pending.len(), 1);
        assert!(pending[0].clear_stale_on_empty);
    }

    #[tokio::test]
    async fn reconcile_preserves_settled_while_blocked_and_prevents_settled_unread() {
        use crate::core_client::{CoreSnapshot, CoreSpace, CoreTab};

        let store = std::sync::Arc::new(Store::open_in_memory().expect("in-memory store"));
        let events = EventBus::new(64);
        let core_client = CoreClient::new(std::path::PathBuf::from("/nonexistent/core.sock"));
        let git_pr = GitPrWorker::new(
            std::sync::Arc::clone(&store),
            events.clone(),
            std::sync::Arc::new(|| "core-test".to_string()),
        );
        let tmp = tempfile::tempdir().expect("tempdir");
        let now = now_ms();
        let tab_locks = Arc::new(TabLockRegistry::new());

        let make_snap = |status: &str, status_kind: &str, turn: i64, active: bool| {
            let mut terminals = BTreeMap::new();
            terminals.insert(
                "term-1".into(),
                CoreTerminal {
                    address: "term-1".into(),
                    status: status.into(),
                    status_kind: status_kind.into(),
                    term_state: "live".into(),
                    turn,
                    agent: "claude".into(),
                    ..Default::default()
                },
            );
            CoreSnapshot {
                core_id: Some("core-test".into()),
                connected: true,
                terminals,
                spaces: vec![CoreSpace {
                    id: "sp1".into(),
                    name: "demo".into(),
                    folder: String::new(),
                    tabs: vec![CoreTab {
                        id: "tb1".into(),
                        space_id: "sp1".into(),
                        index: 1,
                        name: "Thread 1".into(),
                        active,
                        ..Default::default()
                    }],
                    ..Default::default()
                }],
                panes: vec![CorePane {
                    pane: "p1".into(),
                    tab: "tb1".into(),
                    space: "sp1".into(),
                    terminal: Some("term-1".into()),
                    status: status.into(),
                    ..Default::default()
                }],
                ..Default::default()
            }
        };

        // 1. Thread settled while pending_approval stays settled while still pending_approval
        let mut rec_blocked = seed_row("tb1", now - 10_000);
        rec_blocked.title = "Blocked Settled".into();
        rec_blocked.last_seen_tab_name = "Thread 1".into();
        rec_blocked.updated_at = now - 5_000;
        rec_blocked.last_activity_at = now - 5_000;
        rec_blocked.last_status = "pending_approval".into();
        rec_blocked.shelf_state = "settled".into();
        rec_blocked.settled_at = Some(now - 2_000);
        rec_blocked.settled_reason = Some("manual".into());
        rec_blocked.settled_active_anchor = Some("blocked".into());
        rec_blocked.seen_turn = 3;
        rec_blocked.last_turn = 3;
        rec_blocked.unread = true; // stale unread flag should also heal
        store
            .upsert_session(&SessionAggregate::from_persisted_row(rec_blocked))
            .expect("seed tb1");
        let mut rstate = ReconcileState::default();

        core_client
            .set_snapshot_for_test(make_snap("pending_approval", "", 5, false))
            .await;
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        let (after_blocked, _) = store.get_session("tb1").unwrap().unwrap();
        assert!(
            after_blocked.is_settled(),
            "thread settled while pending_approval must stay settled"
        );
        assert!(after_blocked.has_shelved_anchor());
        assert_eq!(after_blocked.last_turn(), 5);
        assert_eq!(after_blocked.seen_turn(), 5);
        assert!(
            !after_blocked.is_unread(),
            "settled thread must clear unread and advance seen_turn"
        );

        // 2. Transitioning pending_approval -> working auto-unsettles immediately
        core_client
            .set_snapshot_for_test(make_snap("working", "", 5, false))
            .await;
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        let (after_resumed, _) = store.get_session("tb1").unwrap().unwrap();
        assert!(
            !after_resumed.is_settled(),
            "transition from settled pending_approval -> working must auto-unsettle"
        );
        assert!(!after_resumed.has_shelved_anchor());
        assert_eq!(after_resumed.activity().as_wire_status(), "working");

        // 3. Thread settled while working auto-unsettles when transitioning to pending_approval
        let mut rec_working = after_resumed.to_persisted_row();
        rec_working.shelf_state = "settled".into();
        rec_working.settled_at = Some(now);
        rec_working.settled_reason = Some("manual".into());
        rec_working.settled_active_anchor = Some("working".into());
        rec_working.last_status = "working".into();
        store
            .upsert_session(&SessionAggregate::from_persisted_row(rec_working))
            .expect("seed working tb1");

        core_client
            .set_snapshot_for_test(make_snap("pending_approval", "", 5, false))
            .await;
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        let (after_hit_approval, _) = store.get_session("tb1").unwrap().unwrap();
        assert!(
            !after_hit_approval.is_settled(),
            "transition from settled working -> pending_approval must auto-unsettle"
        );

        // 4. Settled completed thread with advancing turn keeps unread == false
        let mut rec_done = after_hit_approval.to_persisted_row();
        rec_done.shelf_state = "settled".into();
        rec_done.settled_at = Some(now);
        rec_done.settled_reason = Some("manual".into());
        rec_done.settled_active_anchor = None;
        rec_done.last_status = "completed".into();
        rec_done.unread = false;
        store
            .upsert_session(&SessionAggregate::from_persisted_row(rec_done))
            .expect("seed done tb1");

        core_client
            .set_snapshot_for_test(make_snap("completed", "", 9, false))
            .await;
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        let (after_turn_bump, _) = store.get_session("tb1").unwrap().unwrap();
        assert!(after_turn_bump.is_settled());
        assert_eq!(after_turn_bump.last_turn(), 9);
        assert_eq!(after_turn_bump.seen_turn(), 9);
        assert!(!after_turn_bump.is_unread());
    }

    #[tokio::test]
    async fn reconcile_heals_legacy_t3_dormant_via_doc_cas_and_reclaims_residual_terminals() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let store = std::sync::Arc::new(Store::open_in_memory().expect("in-memory store"));
        let events = EventBus::new(64);
        let tab_locks = Arc::new(TabLockRegistry::new());
        let now = now_ms();

        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            tmp.path(),
            json!({
                "spaces": [{
                    "id": "sp1",
                    "name": "demo",
                    "folder": "/tmp/demo",
                    "tabs": [
                        {
                            "id": "tb-legacy",
                            "name": "Legacy",
                            "root": {
                                "id": "p-leg",
                                "type": "block",
                                "content": {
                                    "mod": "t3-dormant",
                                    "props": {
                                        "tabId": "tb-legacy",
                                        "snapshot": {
                                            "agent": "omp",
                                            "cwd": "/tmp/legacy",
                                            "branch": "main",
                                            "title": "Legacy Sleep",
                                            "previewLines": ["ok"]
                                        }
                                    }
                                }
                            }
                        },
                        {
                            "id": "tb-residual",
                            "name": "Residual",
                            "root": {
                                "id": "p-split",
                                "type": "row",
                                "children": [
                                    {
                                        "id": "p-kd-res",
                                        "type": "block",
                                        "content": {
                                            "mod": "keep-dormant",
                                            "props": {
                                                "tabId": "peer-old/tb-residual",
                                                "snapshot": {
                                                    "agent": "claude",
                                                    "machine": "peer-old",
                                                    "cwd": "/tmp/demo"
                                                }
                                            }
                                        }
                                    },
                                    {
                                        "id": "p-fin",
                                        "type": "block",
                                        "content": { "terminal": "t-fin" }
                                    }
                                ]
                            }
                        },
                        {
                            "id": "tb-kd-heal",
                            "name": "Dormant Heal",
                            "settled": true,
                            "settled_at": now - 5_000,
                            "root": {
                                "id": "p-kd-heal",
                                "type": "block",
                                "content": {
                                    "mod": "keep-dormant",
                                    "props": {
                                        "tabId": "tb-kd-heal",
                                        "snapshot": { "agent": "claude", "cwd": "/tmp/demo" }
                                    }
                                }
                            }
                        }
                    ]
                }]
            }),
            vec![json!({
                "address": "t-fin",
                "status": null,
                "state": "finished"
            })],
        );
        core_client.refresh_all().await.unwrap();

        let git_pr = GitPrWorker::new(
            std::sync::Arc::clone(&store),
            events.clone(),
            std::sync::Arc::new(|| "core-test".to_string()),
        );

        let mk_unloaded = |id: &str| {
            let mut r = seed_row(id, now - 5_000);
            r.updated_at = now - 1_000;
            r.last_activity_at = now - 5_000;
            r.shelf_state = "settled".into();
            r.settled_at = Some(now - 5_000);
            r.settled_reason = Some("manual".into());
            r.dormant = true;
            r.unloaded_at = Some(now - 1_000);
            r.snapshot = Some(SessionSnapshot {
                tab_id: id.into(),
                agent: "claude".into(),
                cwd: "/tmp/demo".into(),
                title: id.into(),
                ..Default::default()
            });
            SessionAggregate::from_persisted_row(r)
        };
        store
            .upsert_session(&mk_unloaded("tb-residual"))
            .expect("seed tb-residual");
        store
            .upsert_session(&mk_unloaded("tb-kd-heal"))
            .expect("seed tb-kd-heal");

        let mut rstate = ReconcileState::default();
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;

        let (leg, _) = store.get_session("tb-legacy").unwrap().unwrap();
        assert!(
            leg.is_dormant(),
            "legacy t3-dormant initializes unloaded=true"
        );
        let leg_snap = leg
            .snapshot()
            .cloned()
            .expect("recovered snapshot from t3-dormant");
        assert_eq!(leg_snap.agent, "omp");
        assert_eq!(leg_snap.cwd, "/tmp/legacy");

        let (residual, _) = store.get_session("tb-residual").unwrap().unwrap();
        assert!(residual.is_dormant());

        let (healed, _) = store.get_session("tb-kd-heal").unwrap().unwrap();
        assert!(healed.is_dormant());

        let st = mock.state.lock().unwrap();
        let leg_root = &st.doc["spaces"][0]["tabs"][0]["root"];
        assert!(root_has_keep_dormant(leg_root));
        let res_root = &st.doc["spaces"][0]["tabs"][1]["root"];
        let res_block = &res_root["children"][0];
        assert_eq!(res_block["content"]["mod"], "keep-dormant");
        assert_eq!(res_block["content"]["props"]["tabId"], "tb-residual");
        assert!(
            res_block["content"]["props"]["snapshot"]
                .get("machine")
                .is_none()
        );
        assert!(
            st.calls.iter().any(|(m, p)| m == "terminal.rm"
                && p.get("terminal").and_then(|v| v.as_str()) == Some("t-fin")),
            "residual finished terminal removed after doc heal"
        );
    }

    #[tokio::test]
    async fn fresh_agy_tab_skips_old_cwd_titles_and_clears_stale_on_sid_attach() {
        use rusqlite::Connection;

        let _home_lock = crate::workers::sessions::TEST_HOME_LOCK.lock().await;
        let tmp = tempfile::tempdir().expect("tempdir");
        let home_tmp = tmp.path().join("home");
        let repo_dir = tmp.path().join("repo");
        let db_dir = home_tmp.join(".gemini/antigravity-cli");
        std::fs::create_dir_all(&repo_dir).unwrap();
        std::fs::create_dir_all(&db_dir).unwrap();
        let _home_guard = crate::workers::sessions::TestHomeGuard::set(&home_tmp);

        let db_path = db_dir.join("conversation_summaries.db");
        let uri_json =
            serde_json::to_string(&vec![format!("file://{}", repo_dir.display())]).unwrap();
        {
            let conn = Connection::open(&db_path).expect("open sqlite");
            conn.execute_batch(
                "CREATE TABLE conversation_summaries (
                    conversation_id TEXT PRIMARY KEY,
                    title TEXT,
                    parent_conversation_id TEXT,
                    workspace_uris TEXT,
                    last_modified_time TEXT
                );",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5)",
                rusqlite::params![
                    "cid-old",
                    "Old Unclaimed Session",
                    "",
                    uri_json,
                    "2026-11-29 10:00:00+00:00"
                ],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5)",
                rusqlite::params![
                    "cid-tab1",
                    "Tab 1 Active Session",
                    "",
                    uri_json,
                    "2026-11-30 05:00:00+00:00"
                ],
            )
            .unwrap();
        }

        let repo_str = repo_dir.to_string_lossy().to_string();
        let store = std::sync::Arc::new(Store::open_in_memory().expect("in-memory store"));
        let events = EventBus::new(64);
        let tab_locks = Arc::new(TabLockRegistry::new());
        let git_pr = GitPrWorker::new(
            std::sync::Arc::clone(&store),
            events.clone(),
            std::sync::Arc::new(|| "core-test".to_string()),
        );
        let mut rstate = ReconcileState::default();

        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            tmp.path(),
            json!({
                "spaces": [{
                    "id": "sp1",
                    "name": "demo",
                    "folder": repo_str,
                    "tabs": [
                        {
                            "id": "tb-claimed",
                            "name": "Tab 1",
                            "root": { "id": "p1", "type": "block", "content": { "terminal": "term-1" } }
                        },
                        {
                            "id": "tb-fresh",
                            "name": "Tab 2",
                            "root": { "id": "p2", "type": "block", "content": { "terminal": "term-2" } }
                        }
                    ]
                }]
            }),
            vec![
                json!({
                    "address": "term-1",
                    "program": "agy",
                    "agent": "agy",
                    "status": { "app": "antigravity", "state": "idle" },
                    "turn": 1,
                    "cwd": repo_dir.to_string_lossy(),
                    "labels": { "keep.agent": "agy", "keep.session_id": "cid-tab1" }
                }),
                json!({
                    "address": "term-2",
                    "program": "agy",
                    "agent": "agy",
                    "status": null,
                    "turn": 0,
                    "cwd": repo_dir.to_string_lossy(),
                    "created_ms": 1_796_015_000_000i64,
                    "labels": { "keep.agent": "agy" }
                }),
            ],
        );
        core_client.refresh_all().await.unwrap();

        // 1. Brand-new untouched agy tab (turn: 0, status: idle, no sid) does not steal old/claimed title.
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        let (claimed, _) = store.get_session("tb-claimed").unwrap().unwrap();
        assert_eq!(claimed.title(), "Tab 1 Active Session");
        let (fresh, _) = store.get_session("tb-fresh").unwrap().unwrap();
        assert_eq!(fresh.jsonl_title(), "");
        assert_eq!(fresh.title(), "demo");

        // 2. Self-heals an existing polluted jsonl_title when untouched (turn: 0, idle, no sid).
        let mut polluted = fresh.to_persisted_row();
        polluted.jsonl_title = "Old Unclaimed Session".into();
        polluted.title = "Old Unclaimed Session".into();
        store
            .upsert_session(&SessionAggregate::from_persisted_row(polluted))
            .unwrap();
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        let (self_healed, _) = store.get_session("tb-fresh").unwrap().unwrap();
        assert_eq!(self_healed.jsonl_title(), "");
        assert_eq!(self_healed.title(), "demo");

        // 3. Once keep.session_id attaches to a brand-new conversation with no summary yet,
        //    any stale jsonl_title is cleared.
        let mut stale_active = self_healed.to_persisted_row();
        stale_active.jsonl_title = "Stale Before Sid".into();
        stale_active.title = "Stale Before Sid".into();
        store
            .upsert_session(&SessionAggregate::from_persisted_row(stale_active))
            .unwrap();
        {
            let mut st = mock.state.lock().unwrap();
            st.terminals.insert(
                "term-2".into(),
                json!({
                    "address": "term-2",
                    "program": "agy",
                    "agent": "agy",
                    "status": { "app": "antigravity", "state": "working" },
                    "turn": 1,
                    "cwd": repo_dir.to_string_lossy(),
                    "created_ms": 1_796_015_000_000i64,
                    "labels": { "keep.agent": "agy", "keep.session_id": "cid-new" }
                }),
            );
        }
        core_client.refresh_all().await.unwrap();
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        let (cleared_on_sid, _) = store.get_session("tb-fresh").unwrap().unwrap();
        assert_eq!(cleared_on_sid.jsonl_title(), "");
        assert_eq!(cleared_on_sid.title(), "demo");

        // 4. Once summary appears for cid-new (after probe throttle), the new title applies.
        {
            let conn = Connection::open(&db_path).expect("open sqlite");
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5)",
                rusqlite::params![
                    "cid-new",
                    "Brand New Agy Task",
                    "",
                    uri_json,
                    "2026-11-30 05:05:00+00:00"
                ],
            )
            .unwrap();
        }
        for (ts, _) in rstate.tab_enrich_checked_at.values_mut() {
            *ts -= 20_000;
        }
        for (ts, _) in rstate.agy_meta_cache.values_mut() {
            *ts -= 20_000;
        }
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        let (updated, _) = store.get_session("tb-fresh").unwrap().unwrap();
        assert_eq!(updated.jsonl_title(), "Brand New Agy Task");
        assert_eq!(updated.title(), "Brand New Agy Task");

        // 5. Unloading an untouched agy tab (turn: 0, idle, no sid) does not stamp old session_id
        //    and atomically updates herdr-app doc via CAS before killing/removing term-2.
        {
            let mut reset_rec = store
                .get_session("tb-fresh")
                .unwrap()
                .unwrap()
                .0
                .to_persisted_row();
            reset_rec.live_agent = None;
            reset_rec.transcript_id = None;
            store
                .upsert_session(&SessionAggregate::from_persisted_row(reset_rec))
                .unwrap();
            let mut st = mock.state.lock().unwrap();
            st.terminals.insert(
                "term-2".into(),
                json!({
                    "address": "term-2",
                    "program": "agy",
                    "agent": "agy",
                    "status": null,
                    "turn": 0,
                    "cwd": repo_dir.to_string_lossy(),
                    "created_ms": 1_796_015_000_000i64,
                    "labels": { "keep.agent": "agy" }
                }),
            );
        }
        core_client.refresh_all().await.unwrap();
        let coord = make_coord(&store, &events, &tab_locks);
        assert!(matches!(
            unload_local_session(&coord, &core_client, "tb-fresh", false).await,
            Ok(Some(_))
        ));
        let (unloaded, _) = store.get_session("tb-fresh").unwrap().unwrap();
        let snap = unloaded.snapshot().expect("dormant snapshot");
        assert_eq!(snap.agent, "agy");
        assert_eq!(snap.transcript_id, "");
        assert_eq!(
            mock.state.lock().unwrap().doc["spaces"][0]["tabs"][1]["root"]["children"][0]["content"]
                ["mod"],
            "keep-dormant"
        );
    }

    #[tokio::test]
    async fn agy_subagent_sid_switch_and_db_miss_preserve_parent_title() {
        use rusqlite::Connection;

        let _home_lock = crate::workers::sessions::TEST_HOME_LOCK.lock().await;
        let tmp = tempfile::tempdir().expect("tempdir");
        let home_tmp = tmp.path().join("home");
        let repo_dir = tmp.path().join("demo");
        let agy_dir = home_tmp.join(".gemini/antigravity-cli");
        std::fs::create_dir_all(repo_dir.join(".git")).unwrap();
        std::fs::create_dir_all(&agy_dir).unwrap();
        let _home_guard = crate::workers::sessions::TestHomeGuard::set(&home_tmp);

        let db_path = agy_dir.join("conversation_summaries.db");
        let uri_json =
            serde_json::to_string(&vec![format!("file://{}", repo_dir.display())]).unwrap();
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE conversation_summaries (
                    conversation_id TEXT PRIMARY KEY,
                    title TEXT,
                    parent_conversation_id TEXT,
                    workspace_uris TEXT,
                    last_modified_time TEXT
                );",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5)",
                rusqlite::params![
                    "cid-root",
                    "Parent Agy Session",
                    "",
                    uri_json,
                    "2026-12-09 10:00:00+00:00"
                ],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5)",
                rusqlite::params![
                    "cid-sub-1",
                    "",
                    "cid-root",
                    uri_json,
                    "2026-12-09 10:01:00+00:00"
                ],
            )
            .unwrap();
        }

        let repo_str = repo_dir.to_string_lossy().to_string();
        let store = std::sync::Arc::new(Store::open_in_memory().expect("in-memory store"));
        let events = EventBus::new(128);
        let tab_locks = Arc::new(TabLockRegistry::new());
        let git_pr = GitPrWorker::new(
            std::sync::Arc::clone(&store),
            events.clone(),
            std::sync::Arc::new(|| "core-test".to_string()),
        );
        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            tmp.path(),
            json!({
                "spaces": [{
                    "id": "sp-1",
                    "name": "demo",
                    "folder": repo_str,
                    "tabs": [{
                        "id": "tb-agy",
                        "name": "",
                        "active": true,
                        "root": { "id": "p-agy", "type": "block", "content": { "terminal": "term-agy" } }
                    }]
                }]
            }),
            vec![json!({
                "address": "term-agy",
                "program": "agy",
                "agent": "agy",
                "status": { "app": "antigravity", "state": "working" },
                "turn": 1,
                "cwd": repo_str,
                "title": "⚙ demo",
                "created_ms": 1_796_800_000_000i64,
                "labels": { "keep.agent": "agy", "keep.session_id": "cid-root" }
            })],
        );
        core_client.refresh_all().await.unwrap();
        let mut rstate = ReconcileState::default();

        // Step 1: initial reconcile picks up cid-root title.
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        let (rec1, _) = store.get_session("tb-agy").unwrap().unwrap();
        assert_eq!(rec1.title(), "Parent Agy Session");
        assert_eq!(rec1.jsonl_title(), "Parent Agy Session");

        // Step 2: Subagent hook overwrites keep.session_id with cid-sub-1 (empty title in DB).
        // Must follow parent_conversation_id and preserve Parent Agy Session!
        {
            let mut st = mock.state.lock().unwrap();
            st.terminals.get_mut("term-agy").unwrap()["labels"]["keep.session_id"] =
                json!("cid-sub-1");
        }
        core_client.refresh_all().await.unwrap();
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        let (rec2, _) = store.get_session("tb-agy").unwrap().unwrap();
        assert_eq!(rec2.title(), "Parent Agy Session");
        assert_eq!(rec2.jsonl_title(), "Parent Agy Session");

        // Step 3: Uncommitted DB race (subagent UUID not inserted yet while prev_sid != "").
        // Must NOT wipe jsonl_title or flip to "demo".
        {
            let mut st = mock.state.lock().unwrap();
            st.terminals.get_mut("term-agy").unwrap()["labels"]["keep.session_id"] =
                json!("cid-uncommitted");
        }
        core_client.refresh_all().await.unwrap();
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        let (rec3, _) = store.get_session("tb-agy").unwrap().unwrap();
        assert_eq!(rec3.title(), "Parent Agy Session");
        assert_eq!(rec3.jsonl_title(), "Parent Agy Session");

        // Step 4: Unloading while terminal still carries cid-sub-1 normalizes snapshot.transcript_id to cid-root.
        {
            let mut st = mock.state.lock().unwrap();
            let term = st.terminals.get_mut("term-agy").unwrap();
            term["labels"]["keep.session_id"] = json!("cid-sub-1");
            term["status"]["state"] = json!("idle");
        }
        core_client.refresh_all().await.unwrap();
        let coord = make_coord(&store, &events, &tab_locks);
        assert!(matches!(
            unload_local_session(&coord, &core_client, "tb-agy", true).await,
            Ok(Some(_))
        ));
        let (unloaded, _) = store.get_session("tb-agy").unwrap().unwrap();
        let snap = unloaded.snapshot().expect("dormant snapshot");
        assert_eq!(snap.transcript_id, "cid-root");
        assert_eq!(snap.transcript_file, "");
        assert_eq!(unloaded.title(), "Parent Agy Session");
    }

    #[tokio::test]
    async fn agy_orphan_subagent_restart_cas_self_heal_and_new_conversation_switch() {
        use rusqlite::Connection;

        let _home_lock = crate::workers::sessions::TEST_HOME_LOCK.lock().await;
        let tmp = tempfile::tempdir().expect("tempdir");
        let home_tmp = tmp.path().join("home");
        let repo_dir = tmp.path().join("demo");
        let agy_dir = home_tmp.join(".gemini/antigravity-cli");
        std::fs::create_dir_all(repo_dir.join(".git")).unwrap();
        std::fs::create_dir_all(&agy_dir).unwrap();
        let _home_guard = crate::workers::sessions::TestHomeGuard::set(&home_tmp);

        let db_path = agy_dir.join("conversation_summaries.db");
        let uri_json =
            serde_json::to_string(&vec![format!("file://{}", repo_dir.display())]).unwrap();
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE conversation_summaries (
                    conversation_id TEXT PRIMARY KEY,
                    title TEXT,
                    parent_conversation_id TEXT,
                    nesting_depth INTEGER NOT NULL DEFAULT 0,
                    agent_name TEXT NOT NULL DEFAULT '',
                    workspace_uris TEXT,
                    last_modified_time TEXT
                );",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                rusqlite::params![
                    "cid-root",
                    "Parent Agy Session",
                    "",
                    0,
                    "",
                    uri_json,
                    "2026-12-09 10:00:00+00:00"
                ],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                rusqlite::params![
                    "cid-sub-1",
                    "",
                    "cid-root",
                    1,
                    "research",
                    uri_json,
                    "2026-12-09 10:01:00+00:00"
                ],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                rusqlite::params![
                    "cid-orphan",
                    "",
                    "",
                    0,
                    "self",
                    uri_json,
                    "2026-12-09 10:02:00+00:00"
                ],
            )
            .unwrap();
        }

        let repo_str = repo_dir.to_string_lossy().to_string();
        let store = std::sync::Arc::new(Store::open_in_memory().expect("in-memory store"));
        let events = EventBus::new(128);
        let tab_locks = Arc::new(TabLockRegistry::new());
        let git_pr = GitPrWorker::new(
            std::sync::Arc::clone(&store),
            events.clone(),
            std::sync::Arc::new(|| "core-test".to_string()),
        );
        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            tmp.path(),
            json!({
                "spaces": [{
                    "id": "sp-1",
                    "name": "demo",
                    "folder": repo_str,
                    "tabs": [
                        {
                            "id": "tb-agy",
                            "name": "",
                            "active": true,
                            "root": { "id": "p-agy", "type": "block", "content": { "terminal": "term-agy" } }
                        },
                        {
                            "id": "tb-agy-sfile",
                            "name": "",
                            "active": false,
                            "root": { "id": "p-agy-2", "type": "block", "content": { "terminal": "term-agy-2" } }
                        }
                    ]
                }]
            }),
            vec![
                json!({
                    "address": "term-agy",
                    "program": "agy",
                    "agent": "agy",
                    "status": { "app": "antigravity", "state": "working" },
                    "turn": 1,
                    "cwd": repo_str,
                    "title": "⚙ demo",
                    "created_ms": 1_796_800_000_000i64,
                    "labels": {
                        "keep.agent": "agy",
                        "keep.session_id": "cid-sub-1",
                        "keep.session_file": "/tmp/synthetic/sub.jsonl"
                    }
                }),
                json!({
                    "address": "term-agy-2",
                    "program": "agy",
                    "agent": "agy",
                    "status": { "app": "antigravity", "state": "idle" },
                    "turn": 1,
                    "cwd": repo_str,
                    "title": "✓ demo",
                    "created_ms": 1_796_800_000_000i64,
                    "labels": {
                        "keep.agent": "agy",
                        "keep.session_id": "cid-root",
                        "keep.session_file": "/tmp/synthetic/sub-stale.jsonl"
                    }
                }),
            ],
        );
        core_client.refresh_all().await.unwrap();
        let mut rstate = ReconcileState::default();

        // 1. Initial reconcile resolves cid-sub-1 -> cid-root, persists live_session_id = cid-root,
        //    and CAS-heals terminal labels (cid-sub-1 -> cid-root, removes keep.session_file).
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;

        let (rec1, _) = store.get_session("tb-agy").unwrap().unwrap();
        assert_eq!(rec1.title(), "Parent Agy Session");
        assert_eq!(rec1.jsonl_title(), "Parent Agy Session");
        assert_eq!(rec1.live_agent(), Some("agy"));
        assert_eq!(rec1.transcript_id(), Some("cid-root"));
        assert_eq!(rec1.transcript_file(), None);

        {
            let st = mock.state.lock().unwrap();
            let labels1 = st.terminals["term-agy"]["labels"].as_object().unwrap();
            assert_eq!(
                labels1.get("keep.session_id").and_then(|v| v.as_str()),
                Some("cid-root")
            );
            assert!(
                !labels1.contains_key("keep.session_file"),
                "stale agy keep.session_file must be deleted by CAS heal"
            );
            let labels2 = st.terminals["term-agy-2"]["labels"].as_object().unwrap();
            assert!(
                !labels2.contains_key("keep.session_file"),
                "stale agy keep.session_file must be deleted even when keep.session_id is already root"
            );
        }

        // 2. Orphan subagent (parent_conversation_id='' + agent_name='self') must NOT clear jsonl_title.
        {
            let mut st = mock.state.lock().unwrap();
            st.terminals.get_mut("term-agy").unwrap()["labels"]["keep.session_id"] =
                json!("cid-orphan");
        }
        core_client.refresh_all().await.unwrap();
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        let (rec_orphan, _) = store.get_session("tb-agy").unwrap().unwrap();
        assert_eq!(rec_orphan.title(), "Parent Agy Session");
        assert_eq!(rec_orphan.jsonl_title(), "Parent Agy Session");

        // 3. Simulated daemon restart (fresh ReconcileState) + uncommitted subagent sid must still
        //    preserve jsonl_title because transcript_id=cid-root was persisted in SQLite.
        let mut restarted_state = ReconcileState::default();
        {
            let mut st = mock.state.lock().unwrap();
            st.terminals.get_mut("term-agy").unwrap()["labels"]["keep.session_id"] =
                json!("cid-uncommitted");
        }
        core_client.refresh_all().await.unwrap();
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut restarted_state,
        )
        .await;
        let (rec_restart, _) = store.get_session("tb-agy").unwrap().unwrap();
        assert_eq!(rec_restart.title(), "Parent Agy Session");
        assert_eq!(rec_restart.jsonl_title(), "Parent Agy Session");

        // 4. Genuine /new conversation switch: confirmed new Root row (even initially empty title)
        //    clears stale jsonl_title, updates transcript_id, and adopts new title once populated.
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                rusqlite::params![
                    "cid-new-root",
                    "",
                    "",
                    0,
                    "",
                    uri_json,
                    "2026-12-09 10:05:00+00:00"
                ],
            )
            .unwrap();
        }
        {
            let mut st = mock.state.lock().unwrap();
            st.terminals.get_mut("term-agy").unwrap()["labels"]["keep.session_id"] =
                json!("cid-new-root");
        }
        core_client.refresh_all().await.unwrap();
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut restarted_state,
        )
        .await;
        let (rec_new_empty, _) = store.get_session("tb-agy").unwrap().unwrap();
        assert_eq!(rec_new_empty.jsonl_title(), "");
        assert_eq!(rec_new_empty.title(), "demo");
        assert_eq!(rec_new_empty.transcript_id(), Some("cid-new-root"));

        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute(
                "UPDATE conversation_summaries SET title = ?1 WHERE conversation_id = ?2",
                rusqlite::params!["New Agy Task", "cid-new-root"],
            )
            .unwrap();
        }
        for (ts, _) in restarted_state.tab_enrich_checked_at.values_mut() {
            *ts -= 20_000;
        }
        for (ts, _) in restarted_state.agy_meta_cache.values_mut() {
            *ts -= 20_000;
        }
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut restarted_state,
        )
        .await;
        let (rec_new_titled, _) = store.get_session("tb-agy").unwrap().unwrap();
        assert_eq!(rec_new_titled.jsonl_title(), "New Agy Task");
        assert_eq!(rec_new_titled.title(), "New Agy Task");

        // 5. Unloading tb-agy-sfile (even if keep.session_file were externally re-added) never stores transcript_file.
        {
            let mut st = mock.state.lock().unwrap();
            st.terminals.get_mut("term-agy-2").unwrap()["labels"]["keep.session_file"] =
                json!("/tmp/synthetic/sub-stale.jsonl");
        }
        core_client.refresh_all().await.unwrap();
        let coord = make_coord(&store, &events, &tab_locks);
        assert!(matches!(
            unload_local_session(&coord, &core_client, "tb-agy-sfile", true).await,
            Ok(Some(_))
        ));
        let (unloaded, _) = store.get_session("tb-agy-sfile").unwrap().unwrap();
        let snap = unloaded.snapshot().expect("dormant snapshot");
        assert_eq!(snap.transcript_id, "cid-root");
        assert_eq!(snap.transcript_file, "");
        assert!(!snap.transcript_file_exists);
    }

    #[tokio::test]
    async fn agy_pending_session_id_promotes_new_root_drops_subagent_expires_and_unloads() {
        use rusqlite::Connection;

        let _home_lock = crate::workers::sessions::TEST_HOME_LOCK.lock().await;
        let tmp = tempfile::tempdir().expect("tempdir");
        let home_tmp = tmp.path().join("home");
        let repo_dir = tmp.path().join("demo");
        let agy_dir = home_tmp.join(".gemini/antigravity-cli");
        std::fs::create_dir_all(repo_dir.join(".git")).unwrap();
        std::fs::create_dir_all(&agy_dir).unwrap();
        let _home_guard = crate::workers::sessions::TestHomeGuard::set(&home_tmp);

        let db_path = agy_dir.join("conversation_summaries.db");
        let uri_json =
            serde_json::to_string(&vec![format!("file://{}", repo_dir.display())]).unwrap();
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE conversation_summaries (
                    conversation_id TEXT PRIMARY KEY,
                    title TEXT,
                    parent_conversation_id TEXT,
                    nesting_depth INTEGER NOT NULL DEFAULT 0,
                    agent_name TEXT NOT NULL DEFAULT '',
                    workspace_uris TEXT,
                    last_modified_time TEXT
                );",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                rusqlite::params![
                    "cid-root",
                    "Root Session",
                    "",
                    0,
                    "",
                    uri_json,
                    "2026-12-09 10:00:00+00:00"
                ],
            )
            .unwrap();
        }

        let repo_str = repo_dir.to_string_lossy().to_string();
        let store = std::sync::Arc::new(Store::open_in_memory().expect("in-memory store"));
        let events = EventBus::new(128);
        let tab_locks = Arc::new(TabLockRegistry::new());
        let git_pr = GitPrWorker::new(
            std::sync::Arc::clone(&store),
            events.clone(),
            std::sync::Arc::new(|| "core-test".to_string()),
        );
        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            tmp.path(),
            json!({
                "spaces": [{
                    "id": "sp-1",
                    "name": "demo",
                    "folder": repo_str,
                    "tabs": [
                        {
                            "id": "tb-switch",
                            "name": "",
                            "active": true,
                            "root": { "id": "p-switch", "type": "block", "content": { "terminal": "term-switch" } }
                        },
                        {
                            "id": "tb-unload-ok",
                            "name": "",
                            "active": false,
                            "root": { "id": "p-unload-ok", "type": "block", "content": { "terminal": "term-unload-ok" } }
                        },
                        {
                            "id": "tb-unload-drop",
                            "name": "",
                            "active": false,
                            "root": { "id": "p-unload-drop", "type": "block", "content": { "terminal": "term-unload-drop" } }
                        },
                        {
                            "id": "tb-unload-resume",
                            "name": "",
                            "active": false,
                            "root": { "id": "p-unload-resume", "type": "block", "content": { "terminal": "term-unload-resume" } }
                        }
                    ]
                }]
            }),
            vec![
                json!({
                    "address": "term-switch",
                    "program": "agy",
                    "agent": "agy",
                    "status": { "app": "antigravity", "state": "idle" },
                    "turn": 1,
                    "cwd": repo_str,
                    "title": "agy",
                    "created_ms": 1_796_800_000_000i64,
                    "labels": {
                        "keep.agent": "agy",
                        "keep.session_id": "cid-root"
                    }
                }),
                json!({
                    "address": "term-unload-ok",
                    "program": "agy",
                    "agent": "agy",
                    "status": { "app": "antigravity", "state": "idle" },
                    "turn": 1,
                    "cwd": repo_str,
                    "title": "agy",
                    "created_ms": 1_796_800_000_000i64,
                    "labels": {
                        "keep.agent": "agy",
                        "keep.session_id": "cid-root"
                    }
                }),
                json!({
                    "address": "term-unload-drop",
                    "program": "agy",
                    "agent": "agy",
                    "status": { "app": "antigravity", "state": "idle" },
                    "turn": 1,
                    "cwd": repo_str,
                    "title": "agy",
                    "created_ms": 1_796_800_000_000i64,
                    "labels": {
                        "keep.agent": "agy",
                        "keep.session_id": "cid-root"
                    }
                }),
                json!({
                    "address": "term-unload-resume",
                    "program": "agy",
                    "agent": "agy",
                    "status": { "app": "antigravity", "state": "idle" },
                    "turn": 1,
                    "cwd": repo_str,
                    "title": "agy",
                    "created_ms": 1_796_800_000_000i64,
                    "labels": {
                        "keep.agent": "agy",
                        "keep.session_id": "cid-root"
                    }
                }),
            ],
        );
        core_client.refresh_all().await.unwrap();
        let mut rstate = ReconcileState::default();

        // Initial reconcile attaches cid-root + Root Session across all tabs.
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        assert_eq!(
            store.get_session("tb-switch").unwrap().unwrap().0.title(),
            "Root Session"
        );

        // 1. Uncommitted new root candidate in keep.pending_session_id:
        //    First tick (NotFound) must preserve Root Session, keep transcript_id=cid-root,
        //    keep keep.pending_session_id intact, and schedule a 1.5s retry via live_claim_due_at.
        {
            let mut st = mock.state.lock().unwrap();
            st.terminals.get_mut("term-switch").unwrap()["labels"]["keep.pending_session_id"] =
                json!("cid-next");
        }
        core_client.refresh_all().await.unwrap();
        let out_uncommitted = reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        assert!(
            out_uncommitted.live_claim_due_at.is_some(),
            "NotFound pending_session_id must schedule a short retry deadline"
        );
        let (rec_pending, _) = store.get_session("tb-switch").unwrap().unwrap();
        assert_eq!(rec_pending.title(), "Root Session");
        assert_eq!(rec_pending.jsonl_title(), "Root Session");
        assert_eq!(rec_pending.transcript_id(), Some("cid-root"));
        {
            let st = mock.state.lock().unwrap();
            let labels = st.terminals["term-switch"]["labels"].as_object().unwrap();
            assert_eq!(
                labels.get("keep.session_id").and_then(|v| v.as_str()),
                Some("cid-root")
            );
            assert_eq!(
                labels
                    .get("keep.pending_session_id")
                    .and_then(|v| v.as_str()),
                Some("cid-next")
            );
        }

        // Now cid-next commits as a Root row; simulate the 1.5s retry delay elapsing.
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                rusqlite::params![
                    "cid-next",
                    "Next Root Session",
                    "",
                    0,
                    "",
                    uri_json,
                    "2026-12-09 10:05:00+00:00"
                ],
            )
            .unwrap();
        }
        for (ts, _) in rstate.tab_enrich_checked_at.values_mut() {
            *ts -= 2_000;
        }
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        let (rec_promoted, _) = store.get_session("tb-switch").unwrap().unwrap();
        assert_eq!(rec_promoted.title(), "Next Root Session");
        assert_eq!(rec_promoted.jsonl_title(), "Next Root Session");
        assert_eq!(rec_promoted.transcript_id(), Some("cid-next"));
        {
            let st = mock.state.lock().unwrap();
            let labels = st.terminals["term-switch"]["labels"].as_object().unwrap();
            assert_eq!(
                labels.get("keep.session_id").and_then(|v| v.as_str()),
                Some("cid-next")
            );
            assert!(
                !labels.contains_key("keep.pending_session_id"),
                "confirmed pending_session_id promotion must delete keep.pending_session_id"
            );
        }

        // 2. Uncommitted subagent that later commits as a child / orphan subagent:
        //    Must NOT alter title or keep.session_id=cid-next, and must clear keep.pending_session_id.
        {
            let mut st = mock.state.lock().unwrap();
            st.terminals.get_mut("term-switch").unwrap()["labels"]["keep.pending_session_id"] =
                json!("cid-sub-late");
        }
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                rusqlite::params![
                    "cid-sub-late",
                    "",
                    "cid-next",
                    1,
                    "research",
                    uri_json,
                    "2026-12-09 10:06:00+00:00"
                ],
            )
            .unwrap();
        }
        core_client.refresh_all().await.unwrap();
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        let (rec_after_sub, _) = store.get_session("tb-switch").unwrap().unwrap();
        assert_eq!(rec_after_sub.title(), "Next Root Session");
        assert_eq!(rec_after_sub.transcript_id(), Some("cid-next"));
        {
            let st = mock.state.lock().unwrap();
            let labels = st.terminals["term-switch"]["labels"].as_object().unwrap();
            assert_eq!(
                labels.get("keep.session_id").and_then(|v| v.as_str()),
                Some("cid-next")
            );
            assert!(!labels.contains_key("keep.pending_session_id"));
        }

        // Also verify orphan subagent with empty parent drops keep.pending_session_id safely.
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                rusqlite::params![
                    "cid-orphan-late",
                    "",
                    "",
                    0,
                    "self",
                    uri_json,
                    "2026-12-09 10:06:30+00:00"
                ],
            )
            .unwrap();
            let mut st = mock.state.lock().unwrap();
            st.terminals.get_mut("term-switch").unwrap()["labels"]["keep.pending_session_id"] =
                json!("cid-orphan-late");
        }
        core_client.refresh_all().await.unwrap();
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        {
            let st = mock.state.lock().unwrap();
            let labels = st.terminals["term-switch"]["labels"].as_object().unwrap();
            assert_eq!(
                labels.get("keep.session_id").and_then(|v| v.as_str()),
                Some("cid-next")
            );
            assert!(!labels.contains_key("keep.pending_session_id"));
        }
        assert_eq!(
            store.get_session("tb-switch").unwrap().unwrap().0.title(),
            "Next Root Session"
        );

        // 3. NotFound keep.pending_session_id after 30s backs off from 1.5s fast retry to 15s,
        //    PRESERVES keep.pending_session_id, and promotes when the Root row commits later.
        {
            let mut st = mock.state.lock().unwrap();
            st.terminals.get_mut("term-switch").unwrap()["labels"]["keep.pending_session_id"] =
                json!("cid-late-live");
        }
        core_client.refresh_all().await.unwrap();
        let out_fast = reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        assert!(out_fast.live_claim_due_at.is_some());
        if let Some((_, first_ts)) = rstate.pending_sid_first_seen_by_tab.get_mut("tb-switch") {
            *first_ts -= 35_000;
        } else {
            panic!("expected pending_sid_first_seen_by_tab entry for cid-late-live");
        }
        let out_backoff = reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        assert!(
            out_backoff.live_claim_due_at.is_none(),
            "NotFound pending_session_id older than 30s must stop 1.5s fast-retry spin"
        );
        {
            let st = mock.state.lock().unwrap();
            let labels = st.terminals["term-switch"]["labels"].as_object().unwrap();
            assert_eq!(
                labels.get("keep.session_id").and_then(|v| v.as_str()),
                Some("cid-next")
            );
            assert_eq!(
                labels
                    .get("keep.pending_session_id")
                    .and_then(|v| v.as_str()),
                Some("cid-late-live"),
                "NotFound pending_session_id must be preserved across backoff for delayed commits"
            );
        }
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                rusqlite::params![
                    "cid-late-live",
                    "Late Committed Root",
                    "",
                    0,
                    "",
                    uri_json,
                    "2026-12-09 10:06:45+00:00"
                ],
            )
            .unwrap();
        }
        for (ts, _) in rstate.tab_enrich_checked_at.values_mut() {
            *ts -= 16_000;
        }
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        assert_eq!(
            store.get_session("tb-switch").unwrap().unwrap().0.title(),
            "Late Committed Root"
        );
        {
            let st = mock.state.lock().unwrap();
            let labels = st.terminals["term-switch"]["labels"].as_object().unwrap();
            assert_eq!(
                labels.get("keep.session_id").and_then(|v| v.as_str()),
                Some("cid-late-live")
            );
            assert!(!labels.contains_key("keep.pending_session_id"));
        }

        // 4. Unload & Dormant & Resume preservation of keep.pending_session_id:
        //    - tb-unload-ok: NotFound pending_session_id is preserved across unload -> dormant reconcile promotes it.
        //    - tb-unload-resume: NotFound pending_session_id is preserved across unload -> resume promotes it.
        //    - tb-unload-drop: UnresolvedSubagent pending_session_id is discarded on unload.
        {
            let mut st = mock.state.lock().unwrap();
            st.terminals.get_mut("term-unload-ok").unwrap()["labels"]["keep.pending_session_id"] =
                json!("cid-late-dormant");
            st.terminals.get_mut("term-unload-resume").unwrap()["labels"]["keep.pending_session_id"] =
                json!("cid-late-resume");
            st.terminals.get_mut("term-unload-drop").unwrap()["labels"]["keep.pending_session_id"] =
                json!("cid-orphan-late");
        }
        core_client.refresh_all().await.unwrap();

        let coord = make_coord(&store, &events, &tab_locks);
        for tid in ["tb-unload-ok", "tb-unload-resume", "tb-unload-drop"] {
            assert!(matches!(
                unload_local_session(&coord, &core_client, tid, true).await,
                Ok(Some(_))
            ));
        }

        let (un_ok, _) = store.get_session("tb-unload-ok").unwrap().unwrap();
        let snap_ok = un_ok.snapshot().expect("snapshot for tb-unload-ok");
        assert_eq!(snap_ok.transcript_id, "cid-root");
        assert_eq!(
            snap_ok.pending_transcript_id.as_deref(),
            Some("cid-late-dormant")
        );
        assert_eq!(snap_ok.transcript_file, "");

        let (un_res, _) = store.get_session("tb-unload-resume").unwrap().unwrap();
        let snap_res = un_res.snapshot().expect("snapshot for tb-unload-resume");
        assert_eq!(snap_res.transcript_id, "cid-root");
        assert_eq!(
            snap_res.pending_transcript_id.as_deref(),
            Some("cid-late-resume")
        );

        let (un_drop, _) = store.get_session("tb-unload-drop").unwrap().unwrap();
        let snap_drop = un_drop.snapshot().expect("snapshot for tb-unload-drop");
        assert_eq!(snap_drop.transcript_id, "cid-root");
        assert_eq!(snap_drop.pending_transcript_id, None);
        assert_eq!(snap_drop.transcript_file, "");

        // Commit both delayed roots AFTER unload while both threads are dormant.
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                rusqlite::params![
                    "cid-late-dormant",
                    "Dormant Promoted Root",
                    "",
                    0,
                    "",
                    uri_json,
                    "2026-12-09 10:07:00+00:00"
                ],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                rusqlite::params![
                    "cid-late-resume",
                    "Resumed Late Root",
                    "",
                    0,
                    "",
                    uri_json,
                    "2026-12-09 10:07:30+00:00"
                ],
            )
            .unwrap();
        }

        // Case A: Reconcile promotes tb-unload-dormant snapshot + title while dormant.
        // Case B: Before reconciling tb-unload-resume, resume_local_session_locked promotes cid-late-resume directly.
        {
            let g_resume = tab_locks.lock("tb-unload-resume").await;
            let resumed = resume_local_session_locked(
                &g_resume,
                &coord,
                &core_client,
                tmp.path(),
                "tb-unload-resume",
                CompoundResumeSpec::default(),
            )
            .await
            .expect("resume promotes pending root");
            assert!(resumed.resumed);
            assert_eq!(resumed.session.transcript_id(), Some("cid-late-resume"));
            let rs_snap = resumed.session.snapshot().expect("resumed snapshot");
            assert_eq!(rs_snap.transcript_id, "cid-late-resume");
            assert_eq!(rs_snap.pending_transcript_id, None);
            let resume_argv = build_resume_command(rs_snap, tmp.path()).join(" ");
            assert!(
                resume_argv.contains("agy") && resume_argv.contains("cid-late-resume"),
                "expected agy resume command for cid-late-resume, got: {resume_argv}"
            );
        }

        core_client.refresh_all().await.unwrap();
        for (ts, _) in rstate.tab_enrich_checked_at.values_mut() {
            *ts -= 20_000;
        }
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        let (dormant_after, _) = store.get_session("tb-unload-ok").unwrap().unwrap();
        assert_eq!(dormant_after.title(), "Dormant Promoted Root");
        assert_eq!(dormant_after.transcript_id(), Some("cid-late-dormant"));
        let dsnap = dormant_after
            .snapshot()
            .expect("dormant snapshot after reconcile");
        assert_eq!(dsnap.transcript_id, "cid-late-dormant");
        assert_eq!(dsnap.pending_transcript_id, None);
    }

    #[tokio::test]
    async fn agy_resume_pending_superseded_by_confirmed_hook_ignores_stale_snapshot_pending() {
        use rusqlite::Connection;

        let _home_lock = crate::workers::sessions::TEST_HOME_LOCK.lock().await;
        let tmp = tempfile::tempdir().expect("tempdir");
        let home_tmp = tmp.path().join("home");
        let repo_dir = tmp.path().join("demo");
        let agy_dir = home_tmp.join(".gemini/antigravity-cli");
        std::fs::create_dir_all(repo_dir.join(".git")).unwrap();
        std::fs::create_dir_all(&agy_dir).unwrap();
        let _home_guard = crate::workers::sessions::TestHomeGuard::set(&home_tmp);

        let db_path = agy_dir.join("conversation_summaries.db");
        let uri_json =
            serde_json::to_string(&vec![format!("file://{}", repo_dir.display())]).unwrap();
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute_batch(
                "CREATE TABLE conversation_summaries (
                    conversation_id TEXT PRIMARY KEY,
                    title TEXT,
                    parent_conversation_id TEXT,
                    nesting_depth INTEGER NOT NULL DEFAULT 0,
                    agent_name TEXT NOT NULL DEFAULT '',
                    workspace_uris TEXT,
                    last_modified_time TEXT
                );",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                rusqlite::params![
                    "cid-root",
                    "Root Session",
                    "",
                    0,
                    "",
                    uri_json,
                    "2026-12-09 10:00:00+00:00"
                ],
            )
            .unwrap();
        }

        let repo_str = repo_dir.to_string_lossy().to_string();
        let store = std::sync::Arc::new(Store::open_in_memory().expect("in-memory store"));
        let events = EventBus::new(128);
        let tab_locks = Arc::new(TabLockRegistry::new());
        let git_pr = GitPrWorker::new(
            std::sync::Arc::clone(&store),
            events.clone(),
            std::sync::Arc::new(|| "core-test".to_string()),
        );
        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            tmp.path(),
            json!({
                "spaces": [{
                    "id": "sp-1",
                    "name": "demo",
                    "folder": repo_str,
                    "tabs": [{
                        "id": "tb-sup",
                        "name": "",
                        "active": true,
                        "root": { "id": "p-sup", "type": "block", "content": { "terminal": "term-sup" } }
                    }]
                }]
            }),
            vec![json!({
                "address": "term-sup",
                "program": "agy",
                "agent": "agy",
                "status": { "app": "antigravity", "state": "idle" },
                "turn": 1,
                "cwd": repo_str,
                "title": "agy",
                "created_ms": 1_796_800_000_000i64,
                "labels": {
                    "keep.agent": "agy",
                    "keep.session_id": "cid-root",
                    "keep.pending_session_id": "cid-pending-b"
                }
            })],
        );
        core_client.refresh_all().await.unwrap();
        let mut rstate = ReconcileState::default();

        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;

        // Unload while cid-pending-b is still NotFound -> retained in dormant snapshot.
        let coord = make_coord(&store, &events, &tab_locks);
        assert!(matches!(
            unload_local_session(&coord, &core_client, "tb-sup", true).await,
            Ok(Some(_))
        ));
        let (unloaded, _) = store.get_session("tb-sup").unwrap().unwrap();
        assert_eq!(
            unloaded
                .snapshot()
                .and_then(|s| s.pending_transcript_id.as_deref()),
            Some("cid-pending-b")
        );

        // Resume BEFORE cid-pending-b commits -> terminal receives keep.pending_session_id,
        // and live snapshot clears pending_transcript_id once transferred to the live terminal.
        let live_tid = {
            let g = tab_locks.lock("tb-sup").await;
            let resumed = resume_local_session_locked(
                &g,
                &coord,
                &core_client,
                tmp.path(),
                "tb-sup",
                CompoundResumeSpec::default(),
            )
            .await
            .expect("resume succeeds");
            assert_eq!(
                resumed
                    .session
                    .snapshot()
                    .and_then(|s| s.pending_transcript_id.as_deref()),
                None
            );
            let st = mock.state.lock().unwrap();
            let (tid, term) = st
                .terminals
                .iter()
                .find(|(_, v)| {
                    v["labels"].get("herdr.tab").and_then(|t| t.as_str()) == Some("tb-sup")
                })
                .expect("spawned terminal");
            assert_eq!(
                term["labels"]
                    .get("keep.pending_session_id")
                    .and_then(|v| v.as_str()),
                Some("cid-pending-b")
            );
            tid.clone()
        };

        // Now a hook confirms conversation C, updating keep.session_id=cid-confirmed-c and clearing
        // keep.pending_session_id on the live terminal. Meanwhile, cid-pending-b commits as a Root.
        {
            let conn = Connection::open(&db_path).unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                rusqlite::params![
                    "cid-confirmed-c",
                    "Conversation C",
                    "",
                    0,
                    "",
                    uri_json,
                    "2026-12-09 10:08:00+00:00"
                ],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                rusqlite::params![
                    "cid-pending-b",
                    "Superseded Candidate B",
                    "",
                    0,
                    "",
                    uri_json,
                    "2026-12-09 10:08:30+00:00"
                ],
            )
            .unwrap();
            let mut st = mock.state.lock().unwrap();
            let term = st.terminals.get_mut(&live_tid).unwrap();
            term["program"] = json!("agy");
            term["agent"] = json!("agy");
            term["status"] = json!({ "app": "antigravity", "state": "idle" });
            term["labels"]["keep.agent"] = json!("agy");
            term["labels"]["keep.session_id"] = json!("cid-confirmed-c");
            term["labels"]
                .as_object_mut()
                .unwrap()
                .remove("keep.pending_session_id");
        }
        core_client.refresh_all().await.unwrap();
        for (ts, _) in rstate.tab_enrich_checked_at.values_mut() {
            *ts -= 20_000;
        }
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;

        let (after_c, _) = store.get_session("tb-sup").unwrap().unwrap();
        assert_eq!(after_c.title(), "Conversation C");
        assert_eq!(after_c.transcript_id(), Some("cid-confirmed-c"));
        {
            let st = mock.state.lock().unwrap();
            let labels = st.terminals[&live_tid]["labels"].as_object().unwrap();
            assert_eq!(
                labels.get("keep.session_id").and_then(|v| v.as_str()),
                Some("cid-confirmed-c")
            );
            assert!(!labels.contains_key("keep.pending_session_id"));
        }

        // Subsequent unload must resume cid-confirmed-c, not superseded cid-pending-b.
        assert!(matches!(
            unload_local_session(&coord, &core_client, "tb-sup", true).await,
            Ok(Some(_))
        ));
        let (final_sess, _) = store.get_session("tb-sup").unwrap().unwrap();
        let final_snap = final_sess.snapshot().expect("final snapshot");
        assert_eq!(final_snap.transcript_id, "cid-confirmed-c");
        assert_eq!(final_snap.pending_transcript_id, None);
    }

    #[tokio::test]
    async fn deleted_tab_tombstone_prevents_resurrection_and_dormant_preserves_snap_title() {
        use crate::core_client::{CorePane, CoreSnapshot, CoreSpace, CoreTab};

        let dir = tempfile::TempDir::new().unwrap();
        let store = std::sync::Arc::new(Store::open(&dir.path().join("state.db")).unwrap());
        let core_client = std::sync::Arc::new(CoreClient::new(std::path::PathBuf::from(
            "/nonexistent/core.sock",
        )));
        let events = EventBus::new(32);
        let git_pr = std::sync::Arc::new(GitPrWorker::new(
            std::sync::Arc::clone(&store),
            events.clone(),
            std::sync::Arc::new(|| "core-test".to_string()),
        ));
        let tab_locks = Arc::new(TabLockRegistry::new());
        let mut rstate = ReconcileState::default();
        let now = now_ms();

        let make_snap = |tabs: Vec<CoreTab>, panes: Vec<CorePane>| CoreSnapshot {
            core_id: Some("core-test".into()),
            connected: true,
            spaces: vec![CoreSpace {
                id: "sp1".into(),
                name: "web-app".into(),
                folder: "/tmp/web-app".into(),
                tabs,
                ..Default::default()
            }],
            panes,
            ..Default::default()
        };

        let dormant_props = serde_json::json!({
            "snapshot": {
                "agent": "agy",
                "sessionId": "22222222-3333-4444-8555-666666666666",
                "cwd": "/tmp/web-app-wt",
                "title": "Retry upload on timeout",
                "capturedAt": now
            }
        });
        let tab1 = CoreTab {
            id: "tb-ghost".into(),
            space_id: "sp1".into(),
            index: 1,
            name: "web-app".into(),
            ..Default::default()
        };
        let pane1 = CorePane {
            pane: "p-ghost".into(),
            tab: "tb-ghost".into(),
            mod_name: Some("keep-dormant".into()),
            props: Some(dormant_props),
            ..Default::default()
        };

        // Dormant tab with empty jsonl_title preserves snapshot.title over placeholder project name
        core_client
            .set_snapshot_for_test(make_snap(vec![tab1.clone()], vec![pane1.clone()]))
            .await;
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            dir.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            dir.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        let (rec, _) = store.get_session("tb-ghost").unwrap().unwrap();
        assert_eq!(rec.title(), "Retry upload on timeout");

        // Deleting in store creates tombstone; even if tab stays open in herdr-core, reconciler does NOT resurrect it
        store.delete_session("tb-ghost").unwrap();
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            dir.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        assert!(store.get_session("tb-ghost").unwrap().is_none());
        assert!(store.list_deleted_tabs().unwrap().contains("tb-ghost"));

        // Inside the default 30s grace window, tombstone is STILL retained even if herdr-core drops the tab
        core_client
            .set_snapshot_for_test(make_snap(vec![], vec![]))
            .await;
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            dir.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        assert!(
            store.list_deleted_tabs().unwrap().contains("tb-ghost"),
            "tombstone must be retained inside 30s grace window"
        );

        // Once the grace period has elapsed (tombstone_prune_grace_ms = 0), tombstone is pruned cleanly
        rstate.tombstone_prune_grace_ms = 0;
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            dir.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        assert!(store.list_deleted_tabs().unwrap().is_empty());
    }

    #[tokio::test]
    async fn unload_and_compound_resume_preserves_multi_pane_layout_without_sticky_labels() {
        let dir = tempfile::TempDir::new().unwrap();
        let repo_dir = dir.path().join("repo");
        std::fs::create_dir_all(&repo_dir).unwrap();
        let repo_str = repo_dir.to_string_lossy().to_string();

        let store = std::sync::Arc::new(Store::open(&dir.path().join("state.db")).unwrap());
        let events = EventBus::new(64);
        let tab_locks = Arc::new(TabLockRegistry::new());

        // Pane 0 (left) is interactive zsh, Pane 1 (right) is Claude (so pick_lead_pane_index picks Pane 1).
        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({
                "spaces": [{
                    "id": "sp1",
                    "name": "repo",
                    "folder": repo_str,
                    "tabs": [{
                        "id": "tb1",
                        "name": "MultiPane",
                        "settled": true,
                        "settled_at": 12345i64,
                        "root": {
                            "id": "p-split",
                            "type": "row",
                            "children": [
                                {
                                    "id": "p-shell",
                                    "type": "block",
                                    "size": { "weight": 0.4 },
                                    "content": { "terminal": "t-sh" }
                                },
                                {
                                    "id": "p-agent",
                                    "type": "block",
                                    "size": { "weight": 0.6 },
                                    "content": { "terminal": "t-ag" }
                                }
                            ]
                        }
                    }]
                }]
            }),
            vec![
                json!({
                    "address": "t-sh",
                    "program": { "key": "shell", "name": "zsh", "shell": true, "agent": false },
                    "foreground": { "name": "zsh", "argv": ["-zsh"], "cwd": repo_dir.to_string_lossy() },
                    "status": null,
                    "cwd": repo_dir.to_string_lossy(),
                }),
                json!({
                    "address": "t-ag",
                    "program": { "key": "claude", "name": "claude", "shell": false, "agent": true },
                    "status": { "app": "claude", "state": "idle" },
                    "turn": 2,
                    "cwd": repo_dir.to_string_lossy(),
                    "labels": { "keep.agent": "claude", "keep.session_id": "sid-pane1" }
                }),
            ],
        );
        core_client.refresh_all().await.unwrap();

        let git_pr = std::sync::Arc::new(GitPrWorker::new(
            std::sync::Arc::clone(&store),
            events.clone(),
            std::sync::Arc::new(|| "core-test".to_string()),
        ));
        let mut rstate = ReconcileState::default();
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            dir.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;

        let coord = make_coord(&store, &events, &tab_locks);
        assert!(
            unload_local_session(&coord, &core_client, "tb1", false)
                .await
                .unwrap()
                .is_some()
        );
        let (unloaded, _) = store.get_session("tb1").unwrap().unwrap();
        assert!(unloaded.is_dormant());
        let snap = unloaded.snapshot().unwrap();
        assert_eq!(snap.agent, "claude");
        assert_eq!(snap.secondary_panes.len(), 1);
        assert_eq!(snap.secondary_panes[0].agent, "shell");
        assert!(snap.pane_layout.is_some());

        // Doc CAS must have replaced root with single keep-dormant BEFORE terminal kill/rm.
        {
            let st = mock.state.lock().unwrap();
            let root = &st.doc["spaces"][0]["tabs"][0]["root"];
            let kd = &root["children"][0];
            assert_eq!(kd["content"]["mod"], "keep-dormant");
            assert_eq!(kd["content"]["props"]["tabId"], "tb1");
            assert!(
                st.terminals.is_empty(),
                "both t-sh and t-ag removed cleanly"
            );
        }

        // Compound resume with unsettle:true restores 2-pane row split (left=shell slot 1, right=claude slot 0)
        // with NO lingering keep-dormant pane and NO sticky keep.agent label!
        let guard = tab_locks.lock("tb1").await;
        let out = resume_local_session_locked(
            &guard,
            &coord,
            &core_client,
            dir.path(),
            "tb1",
            CompoundResumeSpec {
                unsettle: true,
                resume_if_unloaded: Some(true),
                ..Default::default()
            },
        )
        .await
        .expect("compound resume succeeds");
        assert!(out.resumed);
        assert!(!out.session.is_dormant());
        assert!(!out.session.is_settled());

        let st = mock.state.lock().unwrap();
        let tab = &st.doc["spaces"][0]["tabs"][0];
        assert_eq!(tab["root"]["type"], "row");
        let ch = tab["root"]["children"].as_array().unwrap();
        assert_eq!(ch.len(), 2);
        assert_eq!(ch[0]["size"]["weight"], 0.4);
        assert_eq!(ch[1]["size"]["weight"], 0.6);
        // terminal.run must NEVER carry keep.agent or pre-attach herdr.tab; terminal.label sets herdr.tab=tb1 after CAS
        for (m, p) in &st.calls {
            if m == "terminal.run" {
                let labels = p.get("labels").and_then(|v| v.as_object());
                assert!(labels.is_none_or(|m| !m.contains_key("keep.agent")));
                assert!(labels.is_none_or(|m| !m.contains_key("herdr.tab")));
            }
        }
        assert!(
            st.calls.iter().any(|(m, p)| m == "terminal.label"
                && p.pointer("/labels/herdr.tab").and_then(|v| v.as_str()) == Some("tb1")),
            "terminal.label stamps herdr.tab after doc CAS"
        );
    }

    #[tokio::test]
    async fn restore_closed_tab_and_delete_local_thread_atomic_guarantees() {
        let dir = tempfile::TempDir::new().unwrap();
        let repo_dir = dir.path().join("repo");
        std::fs::create_dir_all(&repo_dir).unwrap();
        let repo_str = repo_dir.to_string_lossy().to_string();

        let store = std::sync::Arc::new(Store::open(&dir.path().join("state.db")).unwrap());
        let events = EventBus::new(64);
        let tab_locks = Arc::new(TabLockRegistry::new());
        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({
                "focused_space": "sp1",
                "focused_tab": "tb-live",
                "recent": ["tb-live", "tb-other"],
                "spaces": [{
                    "id": "sp1",
                    "name": "repo",
                    "folder": repo_str,
                    "active": true,
                    "tabs": [{
                        "id": "tb-live",
                        "name": "Live",
                        "active": true,
                        "root": { "id": "p-live", "type": "block", "content": { "terminal": "t-live" } }
                    }]
                }]
            }),
            vec![json!({
                "address": "t-live",
                "status": null,
                "state": "live",
                "cwd": repo_dir.to_string_lossy()
            })],
        );
        core_client.refresh_all().await.unwrap();

        let now = now_ms();
        let coord = make_coord(&store, &events, &tab_locks);
        let mk_arch = |id: &str| {
            let mut r = seed_row(id, now - 10_000);
            r.space_id = "sp-closed".into();
            r.updated_at = now - 5_000;
            r.last_activity_at = now - 5_000;
            r.shelf_state = "archived".into();
            r.archived_at = Some(now - 2_000);
            r.dormant = true;
            r.unloaded_at = Some(now - 2_000);
            r.snapshot = Some(SessionSnapshot {
                tab_id: id.into(),
                agent: "shell".into(),
                cwd: repo_dir.to_string_lossy().to_string(),
                title: id.into(),
                ..Default::default()
            });
            r
        };
        store
            .upsert_session(&SessionAggregate::from_persisted_row(mk_arch(
                "tb-arch-dormant",
            )))
            .unwrap();
        store
            .upsert_session(&SessionAggregate::from_persisted_row(mk_arch(
                "tb-arch-live",
            )))
            .unwrap();
        let mut live_missing = mk_arch("tb-non-arch-missing");
        live_missing.shelf_state = "active".into();
        live_missing.archived_at = None;
        store
            .upsert_session(&SessionAggregate::from_persisted_row(live_missing))
            .unwrap();

        // 1. Non-archived missing tab returns NotFound
        {
            let g = tab_locks.lock("tb-non-arch-missing").await;
            let err = resume_local_session_locked(
                &g,
                &coord,
                &core_client,
                dir.path(),
                "tb-non-arch-missing",
                CompoundResumeSpec {
                    unsettle: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap_err();
            assert!(matches!(err, ResumeError::NotFound(_)));
        }

        // 2. Closed archived tab restored dormant (`autoResumeOnUnsettle == false`)
        {
            let g = tab_locks.lock("tb-arch-dormant").await;
            let (rec, _, _) =
                restore_closed_tab_dormant_locked(&g, &coord, &core_client, "tb-arch-dormant")
                    .await
                    .expect("dormant restore");
            assert!(rec.archived_at().is_none());
            assert!(rec.is_dormant());
            assert_eq!(rec.space_id(), "sp1");
        }

        // 3. Closed archived tab resumed live (`autoResumeOnUnsettle == true`)
        {
            let g = tab_locks.lock("tb-arch-live").await;
            let out = resume_local_session_locked(
                &g,
                &coord,
                &core_client,
                dir.path(),
                "tb-arch-live",
                CompoundResumeSpec {
                    unarchive: true,
                    resume_if_unloaded: Some(true),
                    ..Default::default()
                },
            )
            .await
            .expect("live restore");
            assert!(out.resumed);
            assert!(out.session.archived_at().is_none());
            assert!(!out.session.is_dormant());
        }

        // 4. Delete all tabs -> spaces becomes [] and focused_tab/focused_space/recent scrubbed cleanly
        for tid in ["tb-live", "tb-arch-dormant", "tb-arch-live"] {
            let g = tab_locks.lock(tid).await;
            delete_local_session_locked(&g, &coord, &core_client, tid, true)
                .await
                .expect("delete succeeds");
        }
        {
            let st = mock.state.lock().unwrap();
            assert_eq!(st.doc["spaces"].as_array().unwrap().len(), 0);
            assert!(st.doc["focused_tab"].is_null());
            assert!(st.doc["focused_space"].is_null());
            assert_eq!(st.doc["recent"], json!(["tb-other"]));
        }

        // 5. Disconnected delete rejects live non-archived session, but allows orphan IDs
        let disc_client = CoreClient::new(std::path::PathBuf::from("/nonexistent/core.sock"));
        let mut live_disc = seed_row("tb-live-disc", now);
        live_disc.title = "Live".into();
        store
            .upsert_session(&SessionAggregate::from_persisted_row(live_disc))
            .unwrap();
        let g1 = tab_locks.lock("tb-live-disc").await;
        assert!(matches!(
            delete_local_session_locked(&g1, &coord, &disc_client, "tb-live-disc", true).await,
            Err(DeleteSessionError::CoreDisconnected(_))
        ));
        let g2 = tab_locks.lock("tb-orphan").await;
        assert!(
            delete_local_session_locked(&g2, &coord, &disc_client, "tb-orphan", true)
                .await
                .is_ok()
        );
    }

    #[tokio::test]
    async fn f09_f11_f24_orphan_prune_shell_label_cleanup_and_tick1_worktree_guard() {
        let dir = tempfile::TempDir::new().unwrap();
        let repo = dir.path().join("repo");
        let wt = dir.path().join("repo-wt");
        std::fs::create_dir_all(&repo).unwrap();
        let run_g = |cwd: &Path, args: &[&str]| {
            let mut full_args = vec!["-c", "commit.gpgsign=false"];
            full_args.extend_from_slice(args);
            let o = std::process::Command::new("git")
                .args(&full_args)
                .current_dir(cwd)
                .output()
                .unwrap();
            assert!(
                o.status.success(),
                "{:?}: {}",
                args,
                String::from_utf8_lossy(&o.stderr)
            );
        };
        run_g(&repo, &["init"]);
        run_g(&repo, &["config", "user.email", "qa@example.com"]);
        run_g(&repo, &["config", "user.name", "QA"]);
        std::fs::write(repo.join("README.md"), "hi\n").unwrap();
        run_g(&repo, &["add", "."]);
        run_g(&repo, &["commit", "-m", "init"]);
        run_g(
            &repo,
            &["worktree", "add", "-b", "feat-wt", wt.to_str().unwrap()],
        );

        let store = std::sync::Arc::new(Store::open(&dir.path().join("state.db")).unwrap());
        let events = EventBus::new(64);
        let tab_locks = Arc::new(TabLockRegistry::new());
        let git_pr = std::sync::Arc::new(GitPrWorker::new(
            std::sync::Arc::clone(&store),
            events.clone(),
            std::sync::Arc::new(|| "core-test".to_string()),
        ));

        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({
                "spaces": [{
                    "id": "sp-wt",
                    "name": "repo-wt",
                    "folder": wt.to_string_lossy(),
                    "tabs": [{
                        "id": "tb-sh",
                        "name": "1",
                        "root": { "id": "p-sh", "type": "block", "content": { "terminal": "t-sh" } }
                    }]
                }]
            }),
            vec![json!({
                "address": "t-sh",
                "program": { "key": "shell", "name": "zsh", "shell": true, "agent": false },
                "foreground": { "name": "zsh", "argv": ["-zsh"], "cwd": wt.to_string_lossy() },
                "app": "codex",
                "agent": "codex",
                "status": null,
                "cwd": wt.to_string_lossy(),
                "labels": { "keep.agent": "codex", "keep.session_id": "stale-sid" }
            })],
        );
        core_client.refresh_all().await.unwrap();

        let mut rstate = ReconcileState::default();
        // Pretend t-sh previously ran codex (or test prior_agent_by_term + backdated shell_idle_since)
        rstate
            .prior_agent_by_term
            .insert("t-sh".into(), "codex".into());

        // Seed an active orphan row (should be pruned after 5s) + archived missing row (must stay!)
        let now = now_ms();
        let mut orphan_live = seed_row("tb-orphan-live", now - 10_000);
        orphan_live.space_id = "sp-wt".into();
        orphan_live.title = "Gone".into();
        store
            .upsert_session(&SessionAggregate::from_persisted_row(orphan_live))
            .unwrap();
        let mut orphan_arch = seed_row("tb-orphan-arch", now - 10_000);
        orphan_arch.space_id = "sp-wt".into();
        orphan_arch.title = "Arch".into();
        orphan_arch.shelf_state = "archived".into();
        orphan_arch.archived_at = Some(now - 5_000);
        store
            .upsert_session(&SessionAggregate::from_persisted_row(orphan_arch))
            .unwrap();

        let out1 = reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            dir.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;

        // F-24: Tick-1 worktree was NOT auto-registered as a project!
        assert!(store.list_projects().unwrap().is_empty());
        // F-11: sticky labels cleared via terminal.label and unload stores agent=="shell"
        assert!(
            mock.state
                .lock()
                .unwrap()
                .calls
                .iter()
                .any(|(m, p)| m == "terminal.label"
                    && p.get("terminal").and_then(|v| v.as_str()) == Some("t-sh"))
        );
        {
            let st = mock.state.lock().unwrap();
            let mock_labels = st.terminals["t-sh"]
                .get("labels")
                .and_then(|v| v.as_object())
                .unwrap();
            assert!(!mock_labels.contains_key("keep.agent"));
            assert!(!mock_labels.contains_key("keep.session_id"));
        }
        let snap_after_f11 = core_client.snapshot().await;
        assert!(
            !snap_after_f11.terminals["t-sh"]
                .labels
                .contains_key("keep.agent")
        );
        assert!(
            !snap_after_f11.terminals["t-sh"]
                .labels
                .contains_key("keep.session_id")
        );
        // F-09: not yet pruned at t=0, missing_prune_due_at is set
        assert!(store.get_session("tb-orphan-live").unwrap().is_some());
        assert!(out1.missing_prune_due_at.is_some());

        // Backdate first_missing_at_by_tab past 5s -> active orphan pruned, archived kept!
        mock.state.lock().unwrap().calls.clear();
        if let Some(ts) = rstate.first_missing_at_by_tab.get_mut("tb-orphan-live") {
            *ts -= 6_000;
        }
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            dir.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        assert!(
            !mock
                .state
                .lock()
                .unwrap()
                .calls
                .iter()
                .any(|(m, _)| m == "terminal.label"),
            "second reconcile must not re-emit terminal.label after stale keys are cleared"
        );
        assert!(store.get_session("tb-orphan-live").unwrap().is_none());
        assert!(store.get_session("tb-orphan-arch").unwrap().is_some());

        // F-11 unload: stays "shell" even if pane.app was "codex"
        let coord = make_coord(&store, &events, &tab_locks);
        assert!(
            unload_local_session(&coord, &core_client, "tb-sh", false)
                .await
                .unwrap()
                .is_some()
        );
        let (sh_unloaded, _) = store.get_session("tb-sh").unwrap().unwrap();
        assert_eq!(sh_unloaded.snapshot().unwrap().agent, "shell");
    }

    #[tokio::test]
    async fn unload_keeps_a_plan_waiting_pane_unless_forced_like_a_question() {
        let _home_lock = crate::workers::sessions::TEST_HOME_LOCK.lock().await;
        for kind in ["plan", "question"] {
            let dir = tempfile::TempDir::new().unwrap();
            let _home_guard = crate::workers::sessions::TestHomeGuard::set(dir.path());
            let cwd = dir.path().to_string_lossy().into_owned();
            let store = Arc::new(Store::open_in_memory().unwrap());
            let events = EventBus::new(64);
            let tab_locks = Arc::new(TabLockRegistry::new());
            let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
                dir.path(),
                json!({ "spaces": [{ "id": "sp1", "name": "repo", "folder": cwd, "tabs": [{
                    "id": "tb1", "name": "ask",
                    "root": { "id": "p1", "type": "block", "content": { "terminal": "t1" } }
                }] }] }),
                vec![json!({
                    "address": "t1",
                    "program": { "key": "claude", "name": "claude", "shell": false, "agent": true },
                    "status": { "app": "claude", "state": "blocked", "kind": kind },
                    "state": "live",
                    "turn": 1,
                    "cwd": cwd,
                })],
            );
            core_client.refresh_all().await.unwrap();
            store
                .upsert_session(&SessionAggregate::from_persisted_row(seed_row(
                    "tb1", 1_000,
                )))
                .unwrap();
            let coord = make_coord(&store, &events, &tab_locks);
            let is_live = || mock.state.lock().unwrap().terminals.contains_key("t1");

            let kept = unload_local_session(&coord, &core_client, "tb1", false).await;
            assert!(kept.unwrap().is_none(), "{kind}");
            assert!(is_live(), "{kind}");

            let forced = unload_local_session(&coord, &core_client, "tb1", true).await;
            assert!(forced.unwrap().is_some(), "{kind}");
            assert!(!is_live(), "{kind}");
        }
    }

    #[tokio::test]
    async fn f12_and_f13_live_claim_with_manual_title_and_placeholder_tab_rename() {
        let _home_lock = crate::workers::sessions::TEST_HOME_LOCK.lock().await;
        let dir = tempfile::TempDir::new().unwrap();
        let home_tmp = dir.path().join("home");
        let repo = dir.path().join("repo");
        let codex_dir = home_tmp.join(".codex/sessions/2026/12/01");
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::create_dir_all(&codex_dir).unwrap();
        let _home_guard = crate::workers::sessions::TestHomeGuard::set(&home_tmp);

        let now = now_ms();
        let session_file = codex_dir.join("rollout-2026-12-01-claim123.jsonl");
        let repo_canon = clean_display_path(&canonical_path(&repo));
        std::fs::write(
            &session_file,
            format!(
                "{}\n{}\n",
                json!({
                    "type": "session_meta",
                    "payload": {
                        "id": "claim-sid-123",
                        "cwd": repo_canon,
                        "timestamp": now,
                    }
                }),
                json!({
                    "type": "user_message",
                    "message": "Implement F-12 claim"
                }),
            ),
        )
        .unwrap();

        let store = std::sync::Arc::new(Store::open(&dir.path().join("state.db")).unwrap());
        let events = EventBus::new(64);
        let tab_locks = Arc::new(TabLockRegistry::new());
        let git_pr = std::sync::Arc::new(GitPrWorker::new(
            std::sync::Arc::clone(&store),
            events.clone(),
            std::sync::Arc::new(|| "core-test".to_string()),
        ));

        let repo_str = repo.to_string_lossy().to_string();
        let (_mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({
                "spaces": [{
                    "id": "sp1",
                    "name": "repo",
                    "folder": repo_str,
                    "tabs": [
                        {
                            "id": "tb-manual",
                            "name": "Custom Task Name",
                            "root": { "id": "p1", "type": "block", "content": { "terminal": "t-codex" } }
                        },
                        {
                            "id": "tb-num",
                            "name": "2",
                            "root": { "id": "p2", "type": "block", "content": { "terminal": "t-sh" } }
                        }
                    ]
                }]
            }),
            vec![
                json!({
                    "address": "t-codex",
                    "program": { "key": "codex", "name": "codex", "shell": false, "agent": true },
                    "status": { "app": "codex", "state": "working" },
                    "turn": 1,
                    "created_ms": now - 1_000,
                    "cwd": repo.to_string_lossy()
                }),
                json!({
                    "address": "t-sh",
                    "program": { "key": "shell", "name": "zsh", "shell": true, "agent": false },
                    "status": null,
                    "cwd": repo.to_string_lossy()
                }),
            ],
        );
        core_client.refresh_all().await.unwrap();

        let mut rstate = ReconcileState::default();
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            dir.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;

        // F-13: Custom Task Name adopted as manual without `tab.named`; numeric "2" ignored as placeholder
        let (rec_manual, _) = store.get_session("tb-manual").unwrap().unwrap();
        assert_eq!(rec_manual.title(), "Custom Task Name");
        assert_eq!(rec_manual.title_source(), "manual");
        // F-12: Live claim attached even though title_source == "manual"
        assert_eq!(rec_manual.live_agent(), Some("codex"));
        assert_eq!(rec_manual.transcript_id(), Some("claim-sid-123"));
        assert_eq!(
            rec_manual.transcript_file(),
            Some(clean_display_path(&session_file).as_str())
        );

        let (rec_num, _) = store.get_session("tb-num").unwrap().unwrap();
        assert_eq!(rec_num.title(), "repo");
        assert_eq!(rec_num.title_source(), "auto");

        // F-12 + force unload consumes persisted live claim cleanly
        let coord = make_coord(&store, &events, &tab_locks);
        assert!(
            unload_local_session(&coord, &core_client, "tb-manual", true)
                .await
                .unwrap()
                .is_some()
        );
        let (unloaded, _) = store.get_session("tb-manual").unwrap().unwrap();
        let snap = unloaded.snapshot().unwrap();
        assert_eq!(snap.agent, "codex");
        assert_eq!(snap.transcript_id, "claim-sid-123");
        assert!(snap.transcript_file_exists);
        assert!(unloaded.transcript_id().is_none());
    }

    #[tokio::test]
    async fn resume_then_reunload_preserves_session_id_without_new_turn_or_hooks() {
        let dir = tempfile::TempDir::new().unwrap();
        let repo = dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let repo_str = repo.to_string_lossy().to_string();
        let sfile = dir.path().join("codex-rollout.jsonl");
        std::fs::write(&sfile, "{\"id\":\"sid-orig-77\"}\n").unwrap();
        let sfile_str = sfile.to_string_lossy().to_string();

        let store = std::sync::Arc::new(Store::open(&dir.path().join("state.db")).unwrap());
        let events = EventBus::new(64);
        let tab_locks = Arc::new(TabLockRegistry::new());
        let git_pr = std::sync::Arc::new(GitPrWorker::new(
            std::sync::Arc::clone(&store),
            events.clone(),
            std::sync::Arc::new(|| "core-test".to_string()),
        ));

        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({
                "spaces": [{
                    "id": "sp1",
                    "name": "repo",
                    "folder": repo_str,
                    "tabs": [{
                        "id": "tb1",
                        "name": "Codex",
                        "settled": true,
                        "settled_at": 1000i64,
                        "root": {
                            "id": "p-row-orig",
                            "type": "row",
                            "children": [{
                                "id": "p-lead-orig",
                                "type": "block",
                                "size": { "weight": 1.0 },
                                "content": { "terminal": "t1" }
                            }]
                        }
                    }]
                }]
            }),
            vec![json!({
                "address": "t1",
                "program": { "key": "codex", "name": "codex", "shell": false, "agent": true },
                "status": { "app": "codex", "state": "idle" },
                "turn": 1,
                "cwd": repo.to_string_lossy(),
                "labels": {
                    "keep.agent": "codex",
                    "keep.session_id": "sid-orig-77",
                    "keep.session_file": sfile_str
                }
            })],
        );
        core_client.refresh_all().await.unwrap();

        let mut rstate = ReconcileState::default();
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            dir.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;

        let coord = make_coord(&store, &events, &tab_locks);
        assert!(
            unload_local_session(&coord, &core_client, "tb1", false)
                .await
                .unwrap()
                .is_some()
        );
        {
            let st = mock.state.lock().unwrap();
            let root = &st.doc["spaces"][0]["tabs"][0]["root"];
            assert_eq!(root["id"], "p-row-orig");
            assert_eq!(root["children"][0]["id"], "p-lead-orig");
        }

        // Resume session, then simulate transient wrapper tick + idle codex with turn=0 & NO hook labels
        let guard = tab_locks.lock("tb1").await;
        let out = resume_local_session_locked(
            &guard,
            &coord,
            &core_client,
            dir.path(),
            "tb1",
            CompoundResumeSpec {
                unsettle: true,
                resume_if_unloaded: Some(true),
                ..Default::default()
            },
        )
        .await
        .expect("resume succeeds");
        drop(guard);
        assert!(out.resumed);
        assert_eq!(out.session.live_agent(), Some("codex"));
        assert_eq!(out.session.transcript_id(), Some("sid-orig-77"));
        {
            let st = mock.state.lock().unwrap();
            let root = &st.doc["spaces"][0]["tabs"][0]["root"];
            assert_eq!(root["id"], "p-row-orig");
            assert_eq!(root["children"][0]["id"], "p-lead-orig");
        }

        let new_tid = {
            let mut st = mock.state.lock().unwrap();
            let tid = st.doc["spaces"][0]["tabs"][0]["root"]["children"][0]["content"]["terminal"]
                .as_str()
                .unwrap()
                .to_string();
            // Simulate transient wrapper startup tick (program = sh, no agent yet)
            st.terminals.insert(
                tid.clone(),
                json!({
                    "address": tid,
                    "program": { "key": "sh", "name": "sh", "shell": true, "agent": false },
                    "foreground": { "name": "sh", "argv": ["sh", "-c", "codex --no-daemon resume sid-orig-77"] },
                    "status": null,
                    "turn": 0,
                    "cwd": repo.to_string_lossy()
                }),
            );
            tid
        };
        core_client.refresh_all().await.unwrap();
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            dir.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        assert_eq!(
            store.get_session("tb1").unwrap().unwrap().0.transcript_id(),
            Some("sid-orig-77"),
            "transient startup tick must preserve seeded transcript_id"
        );

        // Now codex settles into idle turn=0 with zero hook labels before re-unload
        {
            let mut st = mock.state.lock().unwrap();
            st.terminals.insert(
                new_tid.clone(),
                json!({
                    "address": new_tid,
                    "program": { "key": "codex", "name": "codex", "shell": false, "agent": true },
                    "status": { "app": "codex", "state": "idle" },
                    "turn": 0,
                    "cwd": repo.to_string_lossy()
                }),
            );
        }
        core_client.refresh_all().await.unwrap();
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            dir.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;

        assert!(
            unload_local_session(&coord, &core_client, "tb1", true)
                .await
                .unwrap()
                .is_some()
        );
        let (reunloaded, _) = store.get_session("tb1").unwrap().unwrap();
        let snap2 = reunloaded.snapshot().expect("re-unloaded snapshot");
        assert_eq!(snap2.agent, "codex");
        assert_eq!(
            snap2.transcript_id, "sid-orig-77",
            "re-unload without new turn must keep original transcript_id"
        );
        assert_eq!(snap2.transcript_file, sfile_str);
        assert!(snap2.transcript_file_exists);
    }

    #[tokio::test]
    async fn reconciler_uses_fresh_store_and_preserves_settled_child_snapshot_across_skipped_tab() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let (_mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({
                "spaces": [{
                    "id": "sp1",
                    "name": "repo",
                    "folder": repo.to_string_lossy(),
                    "tabs": [{
                        "id": "tb1",
                        "name": "Parent",
                        "active": true,
                        "root": { "id": "p1", "type": "block", "content": { "terminal": "t-lead" } }
                    }]
                }]
            }),
            vec![
                json!({ "address": "t-lead", "status": "idle", "state": "live", "cwd": repo.to_string_lossy() }),
                json!({ "address": "t-child", "parent": "t-lead", "status": "working", "state": "live", "cwd": repo.to_string_lossy() }),
            ],
        );
        core_client.refresh_all().await.unwrap();
        let store = std::sync::Arc::new(Store::open_in_memory().unwrap());
        let mut row = seed_row("tb1", now_ms());
        row.title = "Parent".into();
        row.shelf_state = "settled".into();
        row.settled_at = Some(now_ms());
        row.settled_reason = Some("manual".into());
        row.settled_active_anchor = Some("child_working".into());
        store
            .upsert_session(&SessionAggregate::from_persisted_row(row))
            .unwrap();
        let events = EventBus::new(16);
        let tab_locks = Arc::new(TabLockRegistry::default());
        let forest = Arc::new(tokio::sync::RwLock::new(LiveTerminalForest::default()));
        {
            let mut f = forest.write().await;
            let snap = core_client.snapshot().await;
            let sessions = store.list_sessions().unwrap();
            let projs = store.list_projects().unwrap();
            let git = store.list_git_cache().unwrap();
            f.rebuild(&snap, &sessions, &projs, &git, now_ms());
            let baseline = f.capture_active_child_baseline("tb1");
            assert!(!baseline.is_empty());
            let (cur, _) = store.get_session("tb1").unwrap().unwrap();
            let mut r = cur.to_persisted_row();
            r.child_baseline = Some(baseline);
            store
                .upsert_session(&SessionAggregate::from_persisted_row(r))
                .unwrap();
        }
        let coord = SessionCoordinator::new(
            "core-test",
            Arc::clone(&store),
            Arc::clone(&tab_locks),
            Arc::clone(&forest),
            Some(events.clone()),
        );
        let git_pr = std::sync::Arc::new(GitPrWorker::new(
            std::sync::Arc::clone(&store),
            events.clone(),
            std::sync::Arc::new(|| "core-test".to_string()),
        ));
        let mut rstate = ReconcileState::default();
        // Hold tb1 lock so the main reconcile loop skips tb1 via try_lock (simulating concurrent SessionSettle).
        let _held_lock = tab_locks.lock("tb1").await;
        reconcile_local_with_coordinator(
            &coord,
            &core_client,
            &git_pr,
            dir.path(),
            false,
            &mut rstate,
        )
        .await;
        let view = rstate
            .last_live_views
            .get("tb1")
            .expect("live view built for skipped settled parent");
        assert_eq!(view.shelf, "settled");
        let (sess_tb1, _) = store.get_session("tb1").unwrap().unwrap();
        assert!(
            forest
                .read()
                .await
                .child_signals_for_tab("tb1", sess_tb1.child_baseline(), true)
                .has_active_children
        );
    }

    #[tokio::test]
    async fn shelved_child_baseline_persisted_on_session_survives_restart() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("state.db");
        let repo = dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let (_mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({
                "spaces": [{
                    "id": "sp1",
                    "name": "repo",
                    "folder": repo.to_string_lossy(),
                    "tabs": [{
                        "id": "tb-interleave",
                        "name": "Parent",
                        "active": false,
                        "root": { "id": "p1", "type": "block", "content": { "terminal": "t-lead" } }
                    }]
                }]
            }),
            vec![
                json!({ "address": "t-lead", "status": "idle", "state": "live", "cwd": repo.to_string_lossy() }),
                json!({ "address": "t-child", "parent": "t-lead", "status": "awaiting_input", "status_kind": "question", "state": "live", "cwd": repo.to_string_lossy() }),
            ],
        );
        core_client.refresh_all().await.unwrap();

        let store = Store::open(&db_path).unwrap();
        let mut row = seed_row("tb-interleave", now_ms());
        row.title = "Parent".into();
        row.shelf_state = "snoozed".into();
        row.snoozed_at = Some(now_ms());
        row.snoozed_until = Some(now_ms() + 600_000);
        row.settled_active_anchor = Some("child_working".into());
        store
            .upsert_session(&SessionAggregate::from_persisted_row(row))
            .unwrap();

        let snap = core_client.snapshot().await;
        let mut forest = LiveTerminalForest::default();
        forest.rebuild(
            &snap,
            &store.list_sessions().unwrap(),
            &BTreeMap::new(),
            &BTreeMap::new(),
            now_ms(),
        );
        let baseline = forest.capture_active_child_baseline("tb-interleave");
        let (cur, _) = store.get_session("tb-interleave").unwrap().unwrap();
        let mut updated_row = cur.to_persisted_row();
        updated_row.child_baseline = Some(baseline);
        store
            .upsert_session(&SessionAggregate::from_persisted_row(updated_row))
            .unwrap();
        let (cur2, _) = store.get_session("tb-interleave").unwrap().unwrap();
        assert!(
            !forest
                .child_signals_for_tab("tb-interleave", cur2.child_baseline(), true)
                .has_attention_children,
            "baseline must remain intact"
        );
        drop(forest);
        drop(store);

        // Reopening Store + empty LiveTerminalForest simulates daemon restart.
        let store2 = Store::open(&db_path).unwrap();
        let sessions2 = store2.list_sessions().unwrap();
        let mut forest2 = LiveTerminalForest::default();
        forest2.rebuild(
            &snap,
            &sessions2,
            &BTreeMap::new(),
            &BTreeMap::new(),
            now_ms(),
        );
        let (sess2, _) = store2.get_session("tb-interleave").unwrap().unwrap();
        assert!(
            !forest2
                .child_signals_for_tab("tb-interleave", sess2.child_baseline(), true)
                .has_attention_children,
            "restarted daemon must preserve child alert baseline on SessionAggregate and suppress pre-existing awaiting_input"
        );
    }

    #[tokio::test]
    async fn skipped_locked_tab_with_pending_auto_title_preserves_wake_deadline() {
        let dir = tempfile::tempdir().unwrap();
        let (_mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({
                "spaces": [{
                    "id": "sp1",
                    "name": "repo",
                    "folder": dir.path().to_string_lossy(),
                    "tabs": [{
                        "id": "tb1",
                        "name": "Original",
                        "active": true,
                        "root": { "id": "p1", "type": "block", "content": { "terminal": "t1" } }
                    }]
                }]
            }),
            vec![json!({ "address": "t1", "status": "idle", "state": "live", "title": "Pending" })],
        );
        core_client.refresh_all().await.unwrap();
        let store = std::sync::Arc::new(Store::open_in_memory().unwrap());
        let events = EventBus::new(16);
        let tab_locks = Arc::new(TabLockRegistry::default());
        let forest = Arc::new(tokio::sync::RwLock::new(LiveTerminalForest::default()));
        let coord = SessionCoordinator::new(
            "core-test",
            Arc::clone(&store),
            Arc::clone(&tab_locks),
            Arc::clone(&forest),
            Some(events.clone()),
        );
        let git_pr = std::sync::Arc::new(GitPrWorker::new(
            std::sync::Arc::clone(&store),
            events.clone(),
            std::sync::Arc::new(|| "core-test".to_string()),
        ));
        let mut rstate = ReconcileState::default();
        rstate
            .pending_auto_title_by_tab
            .insert("tb1".into(), ("Pending".into(), now_ms() - 100));
        let _held = tab_locks.lock("tb1").await;
        let outcome = reconcile_local_with_coordinator(
            &coord,
            &core_client,
            &git_pr,
            dir.path(),
            false,
            &mut rstate,
        )
        .await;
        assert!(
            outcome.title_settle_due_at.is_some(),
            "locked tab with pending auto-title must keep wake deadline"
        );
        assert!(rstate.pending_auto_title_by_tab.contains_key("tb1"));
    }

    #[tokio::test]
    async fn hook_claimed_tab_clears_live_claim_checked_at_zero_spin() {
        let dir = tempfile::tempdir().unwrap();
        let (_mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({
                "spaces": [{
                    "id": "sp1",
                    "name": "repo",
                    "folder": dir.path().to_string_lossy(),
                    "tabs": [{
                        "id": "tb-hook",
                        "name": "omp",
                        "active": true,
                        "root": { "id": "p1", "type": "block", "content": { "terminal": "t1" } }
                    }]
                }]
            }),
            vec![json!({
                "address": "t1",
                "status": "working",
                "state": "live",
                "cwd": dir.path().to_string_lossy(),
                "foreground": { "program": "omp" }
            })],
        );
        core_client.refresh_all().await.unwrap();
        let store = std::sync::Arc::new(Store::open_in_memory().unwrap());
        let mut hook_row = seed_row("tb-hook", now_ms());
        hook_row.title = "Existing Hook Claim".into();
        hook_row.snapshot = Some(crate::protocol::domain::SessionSnapshot {
            agent: "omp".into(),
            transcript_id: "sid-hook-1".into(),
            transcript_file: "/tmp/sid-hook-1.jsonl".into(),
            cwd: dir.path().to_string_lossy().into(),
            ..Default::default()
        });
        store
            .upsert_session(&SessionAggregate::from_persisted_row(hook_row))
            .unwrap();
        let events = EventBus::new(16);
        let tab_locks = Arc::new(TabLockRegistry::default());
        let coord = make_coord(&store, &events, &tab_locks);
        let git_pr = std::sync::Arc::new(GitPrWorker::new(
            std::sync::Arc::clone(&store),
            events.clone(),
            std::sync::Arc::new(|| "core-test".to_string()),
        ));
        let mut rstate = ReconcileState::default();
        rstate
            .live_claim_checked_at
            .insert("tb-hook".into(), (now_ms() - 5_000, 1));
        let outcome = reconcile_local_with_coordinator(
            &coord,
            &core_client,
            &git_pr,
            dir.path(),
            false,
            &mut rstate,
        )
        .await;
        assert!(
            outcome.live_claim_due_at.is_none(),
            "hook-claimed tab must not keep a past live_claim_due_at spin deadline"
        );
        assert!(
            !rstate.live_claim_checked_at.contains_key("tb-hook"),
            "hook-claimed tab must clear live_claim_checked_at"
        );
    }

    #[tokio::test]
    async fn uncertain_doc_cleanup_waits_until_core_moves_past_pre_write_version() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("state.db")).unwrap();
        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({ "spaces": [] }),
            vec![json!({
                "address": "t-spawn-unc",
                "status": "idle",
                "term_state": "running",
                "title": "claude",
                "cwd": "/tmp"
            })],
        );
        {
            let mut g = mock.state.lock().unwrap();
            g.doc_version = 1;
        }
        let spawned = vec![("t-spawn-unc".to_string(), None)];
        let err = crate::core_client::DocUpdateError::Uncertain {
            pre_write_version: 1,
            message: "EOF from herdr-core".into(),
        };

        // Readback still at pre_write_version == 1 -> cleanup must defer (terminal survives).
        cleanup_spawned_after_doc_update_err(&store, &core_client, "tb-unc", &spawned, &err).await;
        assert!(
            mock.state
                .lock()
                .unwrap()
                .terminals
                .contains_key("t-spawn-unc"),
            "spawned terminal must not be killed while version <= pre_write_version"
        );

        // Repeated call deduplicates and retains IDs durably for retry.
        cleanup_spawned_after_doc_update_err(&store, &core_client, "tb-unc", &spawned, &err).await;
        assert!(
            store.has_deferred_orphan_cleanups(),
            "deferred terminal IDs must be retained durably for retry"
        );
        assert!(
            mock.state
                .lock()
                .unwrap()
                .terminals
                .contains_key("t-spawn-unc"),
            "spawned terminal must not be killed while version <= pre_write_version"
        );

        // Retrying flush while version is still 1 keeps the terminal alive and queued.
        assert_eq!(
            flush_deferred_orphan_cleanups_batch(&store, &core_client, ORPHAN_CLEANUP_BATCH_LIMIT)
                .await,
            OrphanFlushOutcome::PendingWait
        );
        assert!(store.has_deferred_orphan_cleanups());
        assert!(
            mock.state
                .lock()
                .unwrap()
                .terminals
                .contains_key("t-spawn-unc")
        );

        // Once Core advances to version == 2 without referencing t-spawn-unc, deferred flush cleans it up.
        mock.state.lock().unwrap().doc_version = 2;
        assert_eq!(
            flush_deferred_orphan_cleanups_batch(&store, &core_client, ORPHAN_CLEANUP_BATCH_LIMIT)
                .await,
            OrphanFlushOutcome::Idle
        );
        assert!(!store.has_deferred_orphan_cleanups());
        assert!(
            !mock
                .state
                .lock()
                .unwrap()
                .terminals
                .contains_key("t-spawn-unc"),
            "orphan spawned terminal should be cleaned up once version advances past pre_write_version"
        );

        // If a deferred terminal IS referenced in the doc once Core advances, retry drops without killing it.
        mock.state.lock().unwrap().terminals.insert(
            "t-spawn-kept".into(),
            json!({
                "address": "t-spawn-kept",
                "status": "idle",
                "term_state": "running",
                "title": "claude",
                "cwd": "/tmp"
            }),
        );
        mock.state.lock().unwrap().doc_version = 2;
        store
            .record_deferred_orphan_cleanup(DeferredOrphanCleanup {
                min_version: Some(2),
                core_id: None,
                tids: vec!["t-spawn-kept".into()],
            })
            .unwrap();
        {
            let mut g = mock.state.lock().unwrap();
            g.doc = json!({
                "spaces": [{
                    "id": "sp-1",
                    "name": "s",
                    "folder": "/tmp",
                    "tabs": [{
                        "id": "tb-kept",
                        "title": "t",
                        "root": { "type": "pane", "id": "p-1", "terminal": "t-spawn-kept" }
                    }]
                }]
            });
            g.doc_version = 3;
        }
        assert_eq!(
            flush_deferred_orphan_cleanups_batch(&store, &core_client, ORPHAN_CLEANUP_BATCH_LIMIT)
                .await,
            OrphanFlushOutcome::Idle
        );
        assert!(!store.has_deferred_orphan_cleanups());
        assert!(
            mock.state
                .lock()
                .unwrap()
                .terminals
                .contains_key("t-spawn-kept"),
            "committed terminal must not be killed by deferred orphan retry"
        );
    }

    #[tokio::test]
    async fn deferred_orphan_cleanup_retains_on_rm_error_persists_across_reopen_and_batches() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("state.db");
        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({ "spaces": [] }),
            vec![
                json!({ "address": "t-fail", "term_state": "running", "cwd": "/tmp" }),
                json!({ "address": "t-b1", "term_state": "running", "cwd": "/tmp" }),
                json!({ "address": "t-b2", "term_state": "running", "cwd": "/tmp" }),
                json!({ "address": "t-b3", "term_state": "running", "cwd": "/tmp" }),
                json!({ "address": "t-b4", "term_state": "running", "cwd": "/tmp" }),
            ],
        );
        mock.state
            .lock()
            .unwrap()
            .fail_rm_terminals
            .insert("t-fail".into(), "temporary transport error".into());

        // Store > 64 entries and simulate daemon restart by closing and reopening Store.
        {
            let store = Store::open(&db_path).unwrap();
            for i in 0..70 {
                store
                    .record_deferred_orphan_cleanup(DeferredOrphanCleanup {
                        min_version: Some(i),
                        core_id: None,
                        tids: vec![],
                    })
                    .unwrap();
            }
            // Empty entries are ignored; store 70 distinct scopes with tids so none are evicted.
            for i in 10..80 {
                store
                    .record_deferred_orphan_cleanup(DeferredOrphanCleanup {
                        min_version: Some(i),
                        core_id: Some(format!("core-{i}")),
                        tids: vec![format!("t-keep-{i}")],
                    })
                    .unwrap();
            }
            assert_eq!(store.list_deferred_orphan_cleanups().unwrap().len(), 70);
        }

        let reopened = Store::open(&db_path).unwrap();
        assert!(reopened.has_deferred_orphan_cleanups());
        assert_eq!(reopened.list_deferred_orphan_cleanups().unwrap().len(), 70);
        // Nonmatching-Core entries stay untouched across flushes running against another Core.
        assert_eq!(
            flush_deferred_orphan_cleanups_batch(&reopened, &core_client, 4).await,
            OrphanFlushOutcome::PendingWait
        );
        assert_eq!(reopened.list_deferred_orphan_cleanups().unwrap().len(), 70);

        // Core B isolation: pruning resolved entries from core-a / core-10..core-79 must NEVER
        // delete an entry newly recorded for core-b (even with the same tid string).
        reopened
            .record_deferred_orphan_cleanup(DeferredOrphanCleanup {
                min_version: None,
                core_id: Some("core-b".into()),
                tids: vec!["t-b1".into(), "t-keep-10".into()],
            })
            .unwrap();
        let mut stale_resolved = HashSet::new();
        for i in 10..80 {
            stale_resolved.insert((Some(format!("core-{i}")), format!("t-keep-{i}")));
        }
        stale_resolved.insert((Some("core-a".into()), "t-b1".into()));
        assert_eq!(
            reopened
                .apply_deferred_orphan_cleanup_batch(&stale_resolved, &HashSet::new())
                .unwrap(),
            2
        );
        let remaining_entries = reopened.list_deferred_orphan_cleanups().unwrap();
        assert_eq!(remaining_entries.len(), 1);
        assert_eq!(remaining_entries[0].core_id.as_deref(), Some("core-b"));
        assert_eq!(
            remaining_entries[0].tids,
            vec!["t-b1".to_string(), "t-keep-10".to_string()]
        );
        let mut clear_b = HashSet::new();
        clear_b.insert((Some("core-b".into()), "t-b1".into()));
        clear_b.insert((Some("core-b".into()), "t-keep-10".into()));
        assert_eq!(
            reopened
                .apply_deferred_orphan_cleanup_batch(&clear_b, &HashSet::new())
                .unwrap(),
            0
        );
        assert!(!reopened.has_deferred_orphan_cleanups());

        reopened
            .record_deferred_orphan_cleanup(DeferredOrphanCleanup {
                min_version: None,
                core_id: None,
                tids: vec![
                    "t-fail".into(),
                    "t-b1".into(),
                    "t-b2".into(),
                    "t-b3".into(),
                    "t-b4".into(),
                ],
            })
            .unwrap();

        // Batch 1 (limit 2): attempts t-fail (transient error -> rotated behind) and t-b1 (succeeds).
        assert_eq!(
            flush_deferred_orphan_cleanups_batch(&reopened, &core_client, 2).await,
            OrphanFlushOutcome::MoreReady
        );
        assert!(
            !mock.state.lock().unwrap().terminals.contains_key("t-b1"),
            "first removable terminal should be removed in batch 1"
        );
        assert!(
            mock.state.lock().unwrap().terminals.contains_key("t-fail"),
            "transient rm failure must keep terminal ID queued for retry"
        );
        assert!(
            mock.state.lock().unwrap().terminals.contains_key("t-b2"),
            "batch cap of 2 must defer remaining terminals"
        );
        let after_rot = reopened.list_deferred_orphan_cleanups().unwrap();
        assert_eq!(
            after_rot[0].tids.first().map(String::as_str),
            Some("t-b2"),
            "unattempted tids must rotate ahead of failed t-fail"
        );

        // Concurrent record during cleanup must not be clobbered by batch apply.
        let mut resolved = HashSet::new();
        resolved.insert((None, "t-b1".into()));
        reopened
            .record_deferred_orphan_cleanup(DeferredOrphanCleanup {
                min_version: None,
                core_id: None,
                tids: vec!["t-concurrent".into()],
            })
            .unwrap();
        reopened
            .apply_deferred_orphan_cleanup_batch(&resolved, &HashSet::new())
            .unwrap();
        let all_tids: Vec<String> = reopened
            .list_deferred_orphan_cleanups()
            .unwrap()
            .into_iter()
            .flat_map(|e| e.tids)
            .collect();
        assert!(all_tids.contains(&"t-fail".to_string()));
        assert!(all_tids.contains(&"t-concurrent".to_string()));

        // Terminal-absent error clears the entry once encountered.
        mock.state
            .lock()
            .unwrap()
            .fail_rm_terminals
            .insert("t-fail".into(), "terminal not found".into());
        while flush_deferred_orphan_cleanups_batch(&reopened, &core_client, 2).await
            == OrphanFlushOutcome::MoreReady
        {}
        assert!(!reopened.has_deferred_orphan_cleanups());

        // Fair rotation when Scope 1 has 5 > max_terminals (4) with initial 4 failing, followed by Scope 2.
        {
            let mut st = mock.state.lock().unwrap();
            st.fail_rm_terminals.clear();
            for i in 1..=5 {
                let tid = format!("t-s1-{i}");
                st.terminals.insert(
                    tid.clone(),
                    json!({ "address": tid, "term_state": "running", "cwd": "/tmp" }),
                );
                if i <= 4 {
                    st.fail_rm_terminals.insert(tid, "persistent error".into());
                }
            }
            st.terminals.insert(
                "t-s2-good".into(),
                json!({ "address": "t-s2-good", "term_state": "running", "cwd": "/tmp" }),
            );
            st.doc_version = 10;
        }
        reopened
            .record_deferred_orphan_cleanup(DeferredOrphanCleanup {
                min_version: Some(1),
                core_id: None,
                tids: (1..=5).map(|i| format!("t-s1-{i}")).collect(),
            })
            .unwrap();
        reopened
            .record_deferred_orphan_cleanup(DeferredOrphanCleanup {
                min_version: None,
                core_id: None,
                tids: vec!["t-s2-good".into()],
            })
            .unwrap();
        assert_eq!(
            flush_deferred_orphan_cleanups_batch(&reopened, &core_client, 4).await,
            OrphanFlushOutcome::PendingWait
        );
        assert!(
            mock.state.lock().unwrap().terminals.contains_key("t-s1-5"),
            "5th terminal in Scope 1 was skipped in pass 1 due to limit 4"
        );
        assert!(
            mock.state
                .lock()
                .unwrap()
                .terminals
                .contains_key("t-s2-good"),
            "Scope 2 terminal was skipped in pass 1 due to limit 4"
        );
        // Pass 2 must prioritize rotated Scope 2 and Scope 1's unattempted 5th terminal!
        let outcome_pass2 = flush_deferred_orphan_cleanups_batch(&reopened, &core_client, 4).await;
        assert_eq!(outcome_pass2, OrphanFlushOutcome::MoreReady);
        assert!(
            !mock
                .state
                .lock()
                .unwrap()
                .terminals
                .contains_key("t-s2-good"),
            "Scope 2 must not be starved even though Scope 1 exceeded batch limit with failing tids"
        );
        assert!(
            !mock.state.lock().unwrap().terminals.contains_key("t-s1-5"),
            "5th unattempted terminal inside Scope 1 must also be reached in pass 2"
        );
        for i in 1..=4 {
            mock.state
                .lock()
                .unwrap()
                .fail_rm_terminals
                .insert(format!("t-s1-{i}"), "not found".into());
        }
        while flush_deferred_orphan_cleanups_batch(&reopened, &core_client, 4).await
            == OrphanFlushOutcome::MoreReady
        {}
        assert!(!reopened.has_deferred_orphan_cleanups());
    }

    #[tokio::test]
    async fn deferred_orphan_cleanup_mid_kill_core_swap_keeps_entry_pending() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("state.db")).unwrap();
        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({ "spaces": [] }),
            vec![json!({
                "address": "t-swap",
                "status": "idle",
                "term_state": "running",
                "title": "claude",
                "cwd": "/tmp"
            })],
        );
        {
            let mut st = mock.state.lock().unwrap();
            st.hello_core_id = "core-a".into();
            // Even if Core B would report "terminal not found" for Core A's terminal, rm must
            // never be sent to Core B after terminal.kill drops and reconnects to Core B.
            st.fail_rm_terminals
                .insert("t-swap".into(), "terminal not found".into());
            st.drop_conn_on_kill_then_core_id = Some("core-b".into());
        }
        // Snapshot still says core-a (simulating subscription lag across socket swap).
        core_client
            .set_snapshot_for_test(CoreSnapshot {
                connected: true,
                core_id: Some("core-a".into()),
                ..Default::default()
            })
            .await;

        store
            .record_deferred_orphan_cleanup(DeferredOrphanCleanup {
                min_version: None,
                core_id: Some("core-a".into()),
                tids: vec!["t-swap".into()],
            })
            .unwrap();

        let outcome = flush_deferred_orphan_cleanups_batch(&store, &core_client, 4).await;
        assert_eq!(outcome, OrphanFlushOutcome::PendingWait);
        assert!(
            store.has_deferred_orphan_cleanups(),
            "Core A's entry must remain queued when terminal.rm reconnects to Core B"
        );
        let calls = mock.state.lock().unwrap().calls.clone();
        assert!(
            !calls.iter().any(|(m, _)| m == "terminal.rm"),
            "terminal.rm must NOT be issued against Core B connection: {calls:?}"
        );

        // Once Core A is reachable again on the endpoint (even while Core B's stale socket
        // was cached), snapshot core_id causes automatic reconnect to Core A without manual reset.
        {
            let mut st = mock.state.lock().unwrap();
            st.hello_core_id = "core-a".into();
            st.fail_rm_terminals.clear();
        }
        assert_eq!(
            flush_deferred_orphan_cleanups_batch(&store, &core_client, 4).await,
            OrphanFlushOutcome::Idle
        );
        assert!(!store.has_deferred_orphan_cleanups());
        assert!(!mock.state.lock().unwrap().terminals.contains_key("t-swap"));
    }

    #[tokio::test]
    async fn cleanup_spawned_after_doc_update_err_preserves_spawning_core_owner_when_snapshot_switches()
     {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(&dir.path().join("state.db")).unwrap();
        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({ "spaces": [] }),
            Vec::new(),
        );
        {
            let mut st = mock.state.lock().unwrap();
            st.hello_core_id = "core-b".into();
            st.fail_rm_terminals
                .insert("t-from-a".into(), "terminal not found".into());
        }
        core_client
            .set_snapshot_for_test(CoreSnapshot {
                connected: true,
                core_id: Some("core-b".into()),
                ..Default::default()
            })
            .await;

        let spawned_terms = vec![("t-from-a".to_string(), Some("core-a".to_string()))];
        let err = crate::core_client::DocUpdateError::Definitive("tab vanished".into());
        cleanup_spawned_after_doc_update_err(&store, &core_client, "tb-1", &spawned_terms, &err)
            .await;

        let calls = mock.state.lock().unwrap().calls.clone();
        assert!(
            !calls.iter().any(|(m, _)| m == "terminal.rm"),
            "terminal.rm must NOT run against Core B for a terminal spawned on Core A: {calls:?}"
        );
        let persisted = store.list_deferred_orphan_cleanups().unwrap();
        assert_eq!(persisted.len(), 1);
        assert_eq!(persisted[0].core_id.as_deref(), Some("core-a"));
        assert_eq!(persisted[0].tids, vec!["t-from-a".to_string()]);
    }

    #[tokio::test]
    async fn deleted_managed_worktree_and_missing_spaces_never_auto_register_and_stale_rows_prune()
    {
        let dir = tempfile::tempdir().unwrap();
        let root =
            std::path::PathBuf::from(clean_display_path(&dir.path().canonicalize().unwrap()));
        let repo = root.join("main-repo");
        std::fs::create_dir_all(&repo).unwrap();
        let run_git = |cwd: &std::path::Path, args: &[&str]| {
            let out = std::process::Command::new("git")
                .arg("-c")
                .arg("commit.gpgsign=false")
                .args(args)
                .current_dir(cwd)
                .env("GIT_AUTHOR_NAME", "Test")
                .env("GIT_AUTHOR_EMAIL", "test@example.com")
                .env("GIT_COMMITTER_NAME", "Test")
                .env("GIT_COMMITTER_EMAIL", "test@example.com")
                .output()
                .expect("git");
            assert!(
                out.status.success(),
                "{:?}: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
        };
        run_git(&repo, &["init", "-b", "main"]);
        std::fs::write(repo.join("README.md"), "hi\n").unwrap();
        run_git(&repo, &["add", "."]);
        run_git(&repo, &["commit", "-m", "init"]);

        let wt_base = root.join("custom-worktrees");
        let wt_dir = wt_base.join("main-repo").join("keep-123");
        std::fs::create_dir_all(wt_dir.parent().unwrap()).unwrap();
        run_git(
            &repo,
            &[
                "worktree",
                "add",
                "-b",
                "keep/123",
                &clean_display_path(&wt_dir),
            ],
        );
        let deleted_non_managed = root.join("gone-external-dir");

        let store = std::sync::Arc::new(Store::open_in_memory().unwrap());
        store
            .update_settings_patch(
                json!({ "worktreeBaseDir": clean_display_path(&wt_base) })
                    .as_object()
                    .unwrap(),
            )
            .unwrap();

        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({
                "spaces": [
                    {
                        "id": "sp-wt",
                        "name": "main-repo",
                        "folder": clean_display_path(&wt_dir),
                        "tabs": []
                    },
                    {
                        "id": "sp-gone",
                        "name": "gone-external-dir",
                        "folder": clean_display_path(&deleted_non_managed),
                        "tabs": []
                    }
                ]
            }),
            vec![],
        );
        core_client.refresh_all().await.unwrap();
        let events = EventBus::new(32);
        let git_pr = std::sync::Arc::new(GitPrWorker::new(
            std::sync::Arc::clone(&store),
            events.clone(),
            std::sync::Arc::new(|| "core-test".into()),
        ));
        let tab_locks = Arc::new(TabLockRegistry::default());
        let mut rstate = ReconcileState::default();

        // 1. Reconcile while worktree exists -> never auto-registers managed worktree or missing dir.
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            dir.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        assert!(store.list_projects().unwrap().is_empty());

        // 2. Delete the worktree on disk AND poison git_cache with is_git=false, is_worktree=false.
        run_git(
            &repo,
            &[
                "worktree",
                "remove",
                "--force",
                &clean_display_path(&wt_dir),
            ],
        );
        assert!(!wt_dir.exists());
        let wt_str = clean_display_path(&wt_dir);
        store
            .upsert_git_cache_if_changed_with_bus(
                "core-test",
                &crate::protocol::domain::GitInfoRecord {
                    cwd: wt_str.clone(),
                    checked_at: now_ms(),
                    is_git: false,
                    is_worktree: false,
                    root: wt_str.clone(),
                    ..Default::default()
                },
                None,
            )
            .unwrap();

        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            dir.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        assert!(
            store.list_projects().unwrap().is_empty(),
            "deleted managed worktree with poisoned git_cache must not auto-register"
        );

        // 3. F-24 backfill-prune removes legacy non-custom ghost worktree rows even when git_cache says is_git=false,
        //    without creating tombstones, while preserving normal and custom-named projects.
        let ghost_custom_wt = wt_base.join("main-repo").join("keep-ghost-custom");
        let ghost_default_wt = root
            .join(".keep-worktrees")
            .join("main-repo")
            .join("keep-ghost-def");
        let make_proj = |folder: &std::path::Path, custom_name: bool, name: &str| {
            let f = clean_display_path(folder);
            crate::protocol::domain::ProjectRecord {
                key: format!("local::{f}"),
                folder: f,
                machine: None,
                name: name.into(),
                custom_name,
                color: None,
                custom_color: false,
                favicon_path: String::new(),
                favicon_checked_at: 0,
                icon: None,
                sort_order: 0,
                created_at: 1,
                updated_at: 1,
                archived_at: None,
            }
        };
        store
            .upsert_project(&make_proj(&ghost_custom_wt, false, "main-repo"))
            .unwrap();
        store
            .upsert_project(&make_proj(&ghost_default_wt, false, "main-repo"))
            .unwrap();
        store
            .upsert_project(&make_proj(&repo, false, "main-repo"))
            .unwrap();
        let custom_wt_keep = wt_base.join("main-repo").join("keep-custom-pinned");
        store
            .upsert_project(&make_proj(&custom_wt_keep, true, "Custom WT"))
            .unwrap();

        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            dir.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;

        let remaining = store.list_projects().unwrap();
        let remaining_keys: Vec<&String> = remaining.keys().collect();
        assert!(
            !remaining.contains_key(&format!("local::{}", clean_display_path(&ghost_custom_wt))),
            "non-custom ghost row under worktreeBaseDir must be pruned (remaining: {remaining_keys:?})"
        );
        assert!(
            !remaining.contains_key(&format!("local::{}", clean_display_path(&ghost_default_wt))),
            "non-custom ghost row under .keep-worktrees must be pruned (remaining: {remaining_keys:?})"
        );
        assert!(
            remaining.contains_key(&format!("local::{}", clean_display_path(&repo))),
            "normal project must remain (remaining: {remaining_keys:?})"
        );
        assert!(
            remaining.contains_key(&format!("local::{}", clean_display_path(&custom_wt_keep))),
            "custom-named row must remain (remaining: {remaining_keys:?})"
        );
        assert!(
            store.list_deleted_projects().unwrap().is_empty(),
            "backfill-prune must not write deleted_projects tombstones"
        );
        drop(mock);
    }

    #[tokio::test]
    async fn qa_c7_hookless_idle_agy_live_claim_preserves_jsonl_title_and_avoids_oscillation() {
        use rusqlite::Connection;

        let _home_lock = crate::workers::sessions::TEST_HOME_LOCK.lock().await;
        let tmp = tempfile::tempdir().expect("tempdir");
        let home_tmp = tmp.path().join("home");
        let repo_dir = tmp.path().join("syn-repo");
        let db_dir = home_tmp.join(".gemini/antigravity-cli");
        std::fs::create_dir_all(&repo_dir).unwrap();
        std::fs::create_dir_all(&db_dir).unwrap();
        let _home_guard = crate::workers::sessions::TestHomeGuard::set(&home_tmp);

        let db_path = db_dir.join("conversation_summaries.db");
        let uri_json =
            serde_json::to_string(&vec![format!("file://{}", repo_dir.display())]).unwrap();
        {
            let conn = Connection::open(&db_path).expect("open sqlite");
            conn.execute_batch(
                "CREATE TABLE conversation_summaries (
                    conversation_id TEXT PRIMARY KEY,
                    title TEXT,
                    parent_conversation_id TEXT,
                    workspace_uris TEXT,
                    last_modified_time TEXT
                );",
            )
            .unwrap();
            conn.execute(
                "INSERT INTO conversation_summaries VALUES (?1, ?2, ?3, ?4, ?5)",
                rusqlite::params![
                    "syn-agy-session-1",
                    "Synthetic Task Title",
                    "",
                    uri_json,
                    "2026-12-01 05:00:00+00:00"
                ],
            )
            .unwrap();
        }

        let codex_file = tmp.path().join("syn-codex-session.jsonl");
        std::fs::write(
            &codex_file,
            "{\"type\":\"session_meta\",\"payload\":{\"id\":\"syn-codex-1\"}}\n{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"Synthetic Codex Title\"}]}}\n",
        )
        .unwrap();
        let codex_file_str = clean_display_path(&codex_file);

        let repo_str = clean_display_path(&repo_dir);
        let store = std::sync::Arc::new(Store::open_in_memory().expect("in-memory store"));
        let events = EventBus::new(64);
        let tab_locks = Arc::new(TabLockRegistry::new());
        let git_pr = GitPrWorker::new(
            std::sync::Arc::clone(&store),
            events.clone(),
            std::sync::Arc::new(|| "core-test".to_string()),
        );
        let mut rstate = ReconcileState::default();

        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            tmp.path(),
            json!({
                "spaces": [{
                    "id": "sp1",
                    "name": "syn-repo",
                    "folder": repo_str,
                    "tabs": [
                        {
                            "id": "tb-agy-hookless",
                            "name": "Tab 1",
                            "root": { "id": "p1", "type": "block", "content": { "terminal": "term-agy" } }
                        },
                        {
                            "id": "tb-codex-file",
                            "name": "Tab 2",
                            "root": { "id": "p2", "type": "block", "content": { "terminal": "term-codex" } }
                        }
                    ]
                }]
            }),
            vec![
                json!({
                    "address": "term-agy",
                    "program": "agy",
                    "agent": "agy",
                    "status": null,
                    "turn": 0,
                    "cwd": repo_str,
                    "created_ms": 1_796_015_000_000i64
                }),
                json!({
                    "address": "term-codex",
                    "program": { "key": "codex", "name": "codex", "shell": false, "agent": true },
                    "status": { "app": "codex", "state": "idle" },
                    "turn": 0,
                    "cwd": repo_str,
                    "created_ms": 1_796_015_000_000i64
                }),
            ],
        );
        core_client.refresh_all().await.unwrap();

        // Warm up project registration & git_cache so subsequent ticks isolate thread writes.
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;

        // QA-C7-1: Seed claimed hookless 0-turn idle agy session with existing jsonl_title.
        let (agy_rec, _) = store.get_session("tb-agy-hookless").unwrap().unwrap();
        let mut agy_row = agy_rec.to_persisted_row();
        agy_row.live_agent = Some("agy".into());
        agy_row.transcript_id = Some("syn-agy-session-1".into());
        agy_row.transcript_file = None;
        agy_row.jsonl_title = "Synthetic Task Title".into();
        agy_row.title = "Synthetic Task Title".into();
        agy_row.title_source = "auto".into();
        agy_row.last_known_agent = Some("agy".into());
        store
            .upsert_session(&SessionAggregate::from_persisted_row(agy_row))
            .unwrap();

        // QA-C7-2 (live_session_file when transcript_id is empty): Seed hookless 0-turn idle codex session.
        let (codex_rec, _) = store.get_session("tb-codex-file").unwrap().unwrap();
        let mut codex_row = codex_rec.to_persisted_row();
        codex_row.live_agent = Some("codex".into());
        codex_row.transcript_id = None;
        codex_row.transcript_file = Some(codex_file_str.clone());
        codex_row.jsonl_title = "Synthetic Codex Title".into();
        codex_row.title = "Synthetic Codex Title".into();
        codex_row.title_source = "auto".into();
        codex_row.last_known_agent = Some("codex".into());
        store
            .upsert_session(&SessionAggregate::from_persisted_row(codex_row))
            .unwrap();

        let rev_agy_0 = store
            .get_session("tb-agy-hookless")
            .unwrap()
            .unwrap()
            .0
            .revision();
        let rev_codex_0 = store
            .get_session("tb-codex-file")
            .unwrap()
            .unwrap()
            .0
            .revision();
        let seq_0 = store.head_seq().unwrap();
        let epoch_0 = store.write_epoch();

        // Repeated ticks (including expired 15s enrich throttle) must preserve jsonl_title with 0 DB writes.
        for _ in 0..3 {
            for (ts, _) in rstate.tab_enrich_checked_at.values_mut() {
                *ts -= 20_000;
            }
            for (ts, _) in rstate.agy_meta_cache.values_mut() {
                *ts -= 20_000;
            }
            reconcile_local_once(
                &store,
                &core_client,
                &git_pr,
                &events,
                "core-test",
                tmp.path(),
                false,
                &tab_locks,
                &mut rstate,
            )
            .await;

            let (agy_cur, _) = store.get_session("tb-agy-hookless").unwrap().unwrap();
            assert_eq!(agy_cur.jsonl_title(), "Synthetic Task Title");
            assert_eq!(agy_cur.title(), "Synthetic Task Title");
            assert_eq!(
                agy_cur.revision(),
                rev_agy_0,
                "hookless claimed agy session must not bump revision"
            );

            let (codex_cur, _) = store.get_session("tb-codex-file").unwrap().unwrap();
            assert_eq!(codex_cur.jsonl_title(), "Synthetic Codex Title");
            assert_eq!(codex_cur.title(), "Synthetic Codex Title");
            assert_eq!(
                codex_cur.revision(),
                rev_codex_0,
                "hookless live_session_file-only session must not bump revision"
            );

            assert_eq!(
                store.head_seq().unwrap(),
                seq_0,
                "event_log must not grow on no-op hookless ticks"
            );
            assert_eq!(
                store.write_epoch(),
                epoch_0,
                "pre-eval skip_transition must avoid SQLite writes"
            );
        }

        // QA-C7-2 (full EnrichTitle -> reconcile cycle): Start with empty jsonl_title, enrich from DB,
        // then verify subsequent reconcile ticks neither clear nor oscillate jsonl_title.
        let (agy_unenriched, _) = store.get_session("tb-agy-hookless").unwrap().unwrap();
        let mut agy_u_row = agy_unenriched.to_persisted_row();
        agy_u_row.jsonl_title.clear();
        agy_u_row.title = "syn-repo".into();
        agy_u_row.jsonl_title_checked_at = 0;
        store
            .upsert_session(&SessionAggregate::from_persisted_row(agy_u_row))
            .unwrap();
        rstate.tab_enrich_checked_at.remove("tb-agy-hookless");
        rstate.agy_meta_cache.clear();

        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;

        let (after_enrich, _) = store.get_session("tb-agy-hookless").unwrap().unwrap();
        assert_eq!(after_enrich.jsonl_title(), "Synthetic Task Title");
        assert_eq!(after_enrich.title(), "Synthetic Task Title");

        let rev_after_enrich = after_enrich.revision();
        let seq_after_enrich = store.head_seq().unwrap();
        let epoch_after_enrich = store.write_epoch();

        // First check an immediate tick within the 15s enrich throttle, then 3 ticks past 15s.
        for expire_throttle in [false, true, true, true] {
            if expire_throttle {
                for (ts, _) in rstate.tab_enrich_checked_at.values_mut() {
                    *ts -= 20_000;
                }
                for (ts, _) in rstate.agy_meta_cache.values_mut() {
                    *ts -= 20_000;
                }
            }
            reconcile_local_once(
                &store,
                &core_client,
                &git_pr,
                &events,
                "core-test",
                tmp.path(),
                false,
                &tab_locks,
                &mut rstate,
            )
            .await;

            let (stable, _) = store.get_session("tb-agy-hookless").unwrap().unwrap();
            assert_eq!(stable.jsonl_title(), "Synthetic Task Title");
            assert_eq!(stable.title(), "Synthetic Task Title");
            assert_eq!(stable.revision(), rev_after_enrich);
            assert_eq!(store.head_seq().unwrap(), seq_after_enrich);
            assert_eq!(store.write_epoch(), epoch_after_enrich);
        }

        drop(mock);
    }

    #[tokio::test]
    async fn qa_c7_unclaimed_and_mismatched_idle_tabs_clear_stale_jsonl_title() {
        let _home_lock = crate::workers::sessions::TEST_HOME_LOCK.lock().await;
        let tmp = tempfile::tempdir().expect("tempdir");
        let home_tmp = tmp.path().join("home");
        let repo_dir = tmp.path().join("syn-repo");
        std::fs::create_dir_all(&repo_dir).unwrap();
        std::fs::create_dir_all(&home_tmp).unwrap();
        let _home_guard = crate::workers::sessions::TestHomeGuard::set(&home_tmp);

        let repo_str = clean_display_path(&repo_dir);
        let store = std::sync::Arc::new(Store::open_in_memory().expect("in-memory store"));
        let events = EventBus::new(64);
        let tab_locks = Arc::new(TabLockRegistry::new());
        let git_pr = GitPrWorker::new(
            std::sync::Arc::clone(&store),
            events.clone(),
            std::sync::Arc::new(|| "core-test".to_string()),
        );
        let mut rstate = ReconcileState::default();

        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            tmp.path(),
            json!({
                "spaces": [{
                    "id": "sp1",
                    "name": "syn-repo",
                    "folder": repo_str,
                    "tabs": [
                        {
                            "id": "tb-unclaimed",
                            "name": "Tab 1",
                            "root": { "id": "p1", "type": "block", "content": { "terminal": "term-unclaimed" } }
                        },
                        {
                            "id": "tb-mismatched",
                            "name": "Tab 2",
                            "root": { "id": "p2", "type": "block", "content": { "terminal": "term-mismatched" } }
                        }
                    ]
                }]
            }),
            vec![
                json!({
                    "address": "term-unclaimed",
                    "program": "agy",
                    "agent": "agy",
                    "status": null,
                    "turn": 0,
                    "cwd": repo_str,
                    "created_ms": 1_796_015_000_000i64
                }),
                json!({
                    "address": "term-mismatched",
                    "program": "agy",
                    "agent": "agy",
                    "status": null,
                    "turn": 0,
                    "cwd": repo_str,
                    "created_ms": 1_796_015_000_000i64
                }),
            ],
        );
        core_client.refresh_all().await.unwrap();

        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;

        // QA-C7-3 (Healthy control A): Unclaimed 0-turn idle tab with stale jsonl_title clears it.
        let (unclaimed, _) = store.get_session("tb-unclaimed").unwrap().unwrap();
        let mut unclaimed_row = unclaimed.to_persisted_row();
        unclaimed_row.live_agent = None;
        unclaimed_row.transcript_id = None;
        unclaimed_row.transcript_file = None;
        unclaimed_row.snapshot = None;
        unclaimed_row.jsonl_title = "Stale Unclaimed Title".into();
        unclaimed_row.title = "Stale Unclaimed Title".into();
        unclaimed_row.title_source = "auto".into();
        store
            .upsert_session(&SessionAggregate::from_persisted_row(unclaimed_row))
            .unwrap();

        // QA-C7-4 (Healthy control B): Mismatched live_agent ("omp" vs live "agy") ignores stale
        // session claim and clears stale jsonl_title.
        let (mismatched, _) = store.get_session("tb-mismatched").unwrap().unwrap();
        let mut mismatched_row = mismatched.to_persisted_row();
        mismatched_row.live_agent = Some("omp".into());
        mismatched_row.transcript_id = Some("syn-omp-session-9".into());
        mismatched_row.transcript_file = Some("/tmp/syn-omp.jsonl".into());
        mismatched_row.snapshot = None;
        mismatched_row.jsonl_title = "Stale Omp Title".into();
        mismatched_row.title = "Stale Omp Title".into();
        mismatched_row.title_source = "auto".into();
        store
            .upsert_session(&SessionAggregate::from_persisted_row(mismatched_row))
            .unwrap();

        let rev_unclaimed_0 = store
            .get_session("tb-unclaimed")
            .unwrap()
            .unwrap()
            .0
            .revision();
        let rev_mismatched_0 = store
            .get_session("tb-mismatched")
            .unwrap()
            .unwrap()
            .0
            .revision();
        let seq_0 = store.head_seq().unwrap();

        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;

        let (unclaimed_after, _) = store.get_session("tb-unclaimed").unwrap().unwrap();
        assert_eq!(unclaimed_after.jsonl_title(), "");
        assert_eq!(unclaimed_after.title(), "syn-repo");
        assert!(
            unclaimed_after.revision() > rev_unclaimed_0,
            "QA-C7-5: pre-eval must not skip legitimate clear_jsonl_title transition"
        );

        let (mismatched_after, _) = store.get_session("tb-mismatched").unwrap().unwrap();
        assert_eq!(mismatched_after.jsonl_title(), "");
        assert_eq!(mismatched_after.title(), "syn-repo");
        assert!(mismatched_after.live_agent().is_none());
        assert!(mismatched_after.transcript_id().is_none());
        assert!(mismatched_after.transcript_file().is_none());
        assert!(
            mismatched_after.revision() > rev_mismatched_0,
            "QA-C7-5: pre-eval must not skip mismatched-agent clear_jsonl_title transition"
        );

        assert!(store.head_seq().unwrap() > seq_0);
        drop(mock);
    }

    #[tokio::test]
    async fn c4_stale_label_clear_deletes_keys_and_converges_without_loop() {
        let dir = tempfile::TempDir::new().unwrap();
        let proj = dir.path().join("proj-c4");
        std::fs::create_dir_all(&proj).unwrap();

        let store = std::sync::Arc::new(Store::open(&dir.path().join("state.db")).unwrap());
        let events = EventBus::new(64);
        let tab_locks = Arc::new(TabLockRegistry::new());
        let git_pr = std::sync::Arc::new(GitPrWorker::new(
            std::sync::Arc::clone(&store),
            events.clone(),
            std::sync::Arc::new(|| "core-test".to_string()),
        ));

        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({
                "spaces": [{
                    "id": "sp-c4",
                    "name": "Project C4",
                    "folder": proj.to_string_lossy(),
                    "tabs": [{
                        "id": "tb-sh",
                        "name": "ShellTab",
                        "root": { "id": "p-sh", "type": "block", "content": { "terminal": "t-sh" } }
                    }]
                }]
            }),
            vec![json!({
                "address": "t-sh",
                "program": { "key": "shell", "name": "zsh", "shell": true, "agent": false },
                "foreground": { "name": "zsh", "argv": ["-zsh"], "cwd": proj.to_string_lossy() },
                "status": null,
                "cwd": proj.to_string_lossy(),
                "labels": {
                    "keep.agent": "codex",
                    "keep.session_id": "sid-stale-1",
                    "keep.session_file": "/tmp/synthetic/rollout-1.jsonl",
                    "t3.agent": "claude",
                    "t3.session_id": "sid-stale-2",
                    "t3.session_file": "/tmp/synthetic/claude-2.jsonl",
                    "herdr.space": "sp-c4",
                    "herdr.tab": "tb-sh",
                    "custom.tag": "preserve-me"
                }
            })],
        );
        core_client.refresh_all().await.unwrap();

        let mut rstate = ReconcileState::default();
        rstate
            .prior_agent_by_term
            .insert("t-sh".into(), "codex".into());

        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            dir.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;

        let stale_keys = [
            "keep.agent",
            "keep.session_id",
            "keep.session_file",
            "t3.agent",
            "t3.session_id",
            "t3.session_file",
        ];

        // QA-C4-1 & QA-C4-3: MockCore received empty-string deletions only for stale keys,
        // and both MockCore and CoreClient::snapshot() deleted stale keys while keeping others.
        {
            let st = mock.state.lock().unwrap();
            let label_calls: Vec<&Value> = st
                .calls
                .iter()
                .filter(|(m, p)| {
                    m == "terminal.label"
                        && p.get("terminal").and_then(|v| v.as_str()) == Some("t-sh")
                })
                .map(|(_, p)| p)
                .collect();
            assert_eq!(label_calls.len(), 1, "expected 1 terminal.label call");
            let sent_labels = label_calls[0]
                .get("labels")
                .and_then(|v| v.as_object())
                .expect("labels map in RPC");
            for k in stale_keys {
                assert_eq!(
                    sent_labels.get(k).and_then(|v| v.as_str()),
                    Some(""),
                    "stale key {k} must be deleted via empty string"
                );
            }
            for keep_k in ["herdr.space", "herdr.tab", "custom.tag"] {
                assert!(
                    !sent_labels.contains_key(keep_k),
                    "unrelated label {keep_k} must not be included in delete patch"
                );
            }

            let mock_labels = st.terminals["t-sh"]
                .get("labels")
                .and_then(|v| v.as_object())
                .expect("mock terminal labels");
            for k in stale_keys {
                assert!(
                    !mock_labels.contains_key(k),
                    "MockCore must remove stale key {k}, remaining: {mock_labels:?}"
                );
            }
            assert_eq!(
                mock_labels.get("herdr.space").and_then(|v| v.as_str()),
                Some("sp-c4")
            );
            assert_eq!(
                mock_labels.get("herdr.tab").and_then(|v| v.as_str()),
                Some("tb-sh")
            );
            assert_eq!(
                mock_labels.get("custom.tag").and_then(|v| v.as_str()),
                Some("preserve-me")
            );
        }

        let snap_after_1 = core_client.snapshot().await;
        let snap_labels = &snap_after_1.terminals["t-sh"].labels;
        for k in stale_keys {
            assert!(
                !snap_labels.contains_key(k),
                "CoreClient::snapshot() must remove stale key {k}, remaining: {snap_labels:?}"
            );
        }
        assert_eq!(
            snap_labels.get("herdr.space").map(String::as_str),
            Some("sp-c4")
        );
        assert_eq!(
            snap_labels.get("herdr.tab").map(String::as_str),
            Some("tb-sh")
        );
        assert_eq!(
            snap_labels.get("custom.tag").map(String::as_str),
            Some("preserve-me")
        );

        // QA-C4-2: Subsequent reconcile_local_once calls emit 0 terminal.label RPCs.
        mock.state.lock().unwrap().calls.clear();
        for tick in 2..=3 {
            reconcile_local_once(
                &store,
                &core_client,
                &git_pr,
                &events,
                "core-test",
                dir.path(),
                false,
                &tab_locks,
                &mut rstate,
            )
            .await;
            let st = mock.state.lock().unwrap();
            let extra_label_calls = st
                .calls
                .iter()
                .filter(|(m, _)| m == "terminal.label")
                .count();
            assert_eq!(
                extra_label_calls, 0,
                "tick {tick} must emit 0 terminal.label RPCs after convergence"
            );
        }
        drop(mock);
    }

    #[tokio::test]
    async fn c4_live_agent_tab_keeps_labels_untouched() {
        let dir = tempfile::TempDir::new().unwrap();
        let proj = dir.path().join("proj-ag");
        std::fs::create_dir_all(&proj).unwrap();

        let store = std::sync::Arc::new(Store::open(&dir.path().join("state.db")).unwrap());
        let events = EventBus::new(64);
        let tab_locks = Arc::new(TabLockRegistry::new());
        let git_pr = std::sync::Arc::new(GitPrWorker::new(
            std::sync::Arc::clone(&store),
            events.clone(),
            std::sync::Arc::new(|| "core-test".to_string()),
        ));

        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({
                "spaces": [{
                    "id": "sp-ag",
                    "name": "Project Agent",
                    "folder": proj.to_string_lossy(),
                    "tabs": [{
                        "id": "tb-ag",
                        "name": "AgentTab",
                        "root": { "id": "p-ag", "type": "block", "content": { "terminal": "t-ag" } }
                    }]
                }]
            }),
            vec![json!({
                "address": "t-ag",
                "program": { "key": "codex", "name": "codex", "shell": false, "agent": true },
                "foreground": { "name": "codex", "argv": ["codex"], "cwd": proj.to_string_lossy() },
                "app": "codex",
                "agent": "codex",
                "status": "idle",
                "cwd": proj.to_string_lossy(),
                "labels": {
                    "keep.agent": "codex",
                    "keep.session_id": "sid-live-1",
                    "keep.session_file": "/tmp/synthetic/live-1.jsonl",
                    "herdr.space": "sp-ag",
                    "custom.tag": "user-val"
                }
            })],
        );
        core_client.refresh_all().await.unwrap();

        let mut rstate = ReconcileState::default();
        for _ in 0..2 {
            reconcile_local_once(
                &store,
                &core_client,
                &git_pr,
                &events,
                "core-test",
                dir.path(),
                false,
                &tab_locks,
                &mut rstate,
            )
            .await;
        }

        let label_calls = mock
            .state
            .lock()
            .unwrap()
            .calls
            .iter()
            .filter(|(m, _)| m == "terminal.label")
            .count();
        assert_eq!(
            label_calls, 0,
            "live agent tab must not clear keep.* labels"
        );
        let snap = core_client.snapshot().await;
        let labels = &snap.terminals["t-ag"].labels;
        assert_eq!(labels.get("keep.agent").map(String::as_str), Some("codex"));
        assert_eq!(
            labels.get("keep.session_id").map(String::as_str),
            Some("sid-live-1")
        );
        assert_eq!(
            labels.get("keep.session_file").map(String::as_str),
            Some("/tmp/synthetic/live-1.jsonl")
        );
        assert_eq!(labels.get("herdr.space").map(String::as_str), Some("sp-ag"));
        assert_eq!(
            labels.get("custom.tag").map(String::as_str),
            Some("user-val")
        );
        drop(mock);
    }

    #[tokio::test]
    async fn c4_label_terminal_error_does_not_mark_mutated_and_retries_safely() {
        let dir = tempfile::TempDir::new().unwrap();
        let proj = dir.path().join("proj-err");
        std::fs::create_dir_all(&proj).unwrap();

        let store = std::sync::Arc::new(Store::open(&dir.path().join("state.db")).unwrap());
        let events = EventBus::new(64);
        let tab_locks = Arc::new(TabLockRegistry::new());
        let git_pr = std::sync::Arc::new(GitPrWorker::new(
            std::sync::Arc::clone(&store),
            events.clone(),
            std::sync::Arc::new(|| "core-test".to_string()),
        ));

        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({
                "spaces": [{
                    "id": "sp-err",
                    "name": "Project Err",
                    "folder": proj.to_string_lossy(),
                    "tabs": [{
                        "id": "tb-err",
                        "name": "ErrTab",
                        "root": { "id": "p-err", "type": "block", "content": { "terminal": "t-err" } }
                    }]
                }]
            }),
            vec![json!({
                "address": "t-err",
                "program": { "key": "shell", "name": "zsh", "shell": true, "agent": false },
                "foreground": { "name": "zsh", "argv": ["-zsh"], "cwd": proj.to_string_lossy() },
                "status": null,
                "cwd": proj.to_string_lossy(),
                "labels": {
                    "keep.agent": "claude",
                    "keep.session_id": "sid-err-1",
                    "herdr.space": "sp-err",
                    "custom.tag": "keep-me"
                }
            })],
        );
        core_client.refresh_all().await.unwrap();

        {
            let mut st = mock.state.lock().unwrap();
            st.fail_label_terminals
                .insert("t-err".into(), "injected label failure".into());
        }

        let mut updates = core_client.subscribe_updates();
        let mut rstate = ReconcileState::default();
        rstate
            .prior_agent_by_term
            .insert("t-err".into(), "claude".into());

        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            dir.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;

        // Error path: no TerminalChanged emitted, stale labels still present, prior_agent_by_term retained for retry.
        while let Ok(upd) = updates.try_recv() {
            assert!(
                !matches!(
                    upd,
                    crate::core_client::CoreUpdate::TerminalChanged { ref address } if address == "t-err"
                ),
                "failed terminal.label must not emit TerminalChanged"
            );
        }
        assert!(
            rstate.prior_agent_by_term.contains_key("t-err"),
            "prior_agent_by_term must stay intact when terminal.label fails so retry runs cleanly"
        );
        let snap_err = core_client.snapshot().await;
        assert_eq!(
            snap_err.terminals["t-err"]
                .labels
                .get("keep.agent")
                .map(String::as_str),
            Some("claude")
        );

        // Clear the error and run next reconcile: retries immediately and converges.
        mock.state.lock().unwrap().fail_label_terminals.clear();
        mock.state.lock().unwrap().calls.clear();

        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            dir.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;

        let retry_calls = mock
            .state
            .lock()
            .unwrap()
            .calls
            .iter()
            .filter(|(m, _)| m == "terminal.label")
            .count();
        assert_eq!(retry_calls, 1, "retry tick must issue terminal.label");
        assert!(
            !rstate.prior_agent_by_term.contains_key("t-err"),
            "prior_agent_by_term must clear after successful label deletion"
        );
        let snap_ok = core_client.snapshot().await;
        assert!(!snap_ok.terminals["t-err"].labels.contains_key("keep.agent"));
        assert!(
            !snap_ok.terminals["t-err"]
                .labels
                .contains_key("keep.session_id")
        );
        assert_eq!(
            snap_ok.terminals["t-err"]
                .labels
                .get("herdr.space")
                .map(String::as_str),
            Some("sp-err")
        );
        assert_eq!(
            snap_ok.terminals["t-err"]
                .labels
                .get("custom.tag")
                .map(String::as_str),
            Some("keep-me")
        );
        drop(mock);
    }

    #[tokio::test]
    async fn c4_reconcile_skips_stale_label_clear_when_replacement_session_arrives_mid_tick() {
        let dir = tempfile::TempDir::new().unwrap();
        let proj = dir.path().join("proj-race");
        std::fs::create_dir_all(&proj).unwrap();

        let store = std::sync::Arc::new(Store::open(&dir.path().join("state.db")).unwrap());
        let events = EventBus::new(64);
        let tab_locks = Arc::new(TabLockRegistry::new());
        let git_pr = std::sync::Arc::new(GitPrWorker::new(
            std::sync::Arc::clone(&store),
            events.clone(),
            std::sync::Arc::new(|| "core-test".to_string()),
        ));

        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({
                "spaces": [{
                    "id": "sp-race",
                    "name": "Project Race",
                    "folder": proj.to_string_lossy(),
                    "tabs": [{
                        "id": "tb-race",
                        "name": "RaceTab",
                        "root": { "id": "p-race", "type": "block", "content": { "terminal": "t-race" } }
                    }]
                }]
            }),
            vec![json!({
                "address": "t-race",
                "program": { "key": "shell", "name": "zsh", "shell": true, "agent": false },
                "foreground": { "name": "zsh", "argv": ["-zsh"], "cwd": proj.to_string_lossy() },
                "status": null,
                "cwd": proj.to_string_lossy(),
                "labels": {
                    "keep.agent": "codex",
                    "keep.session_id": "sid-old",
                    "keep.session_file": "/tmp/synthetic/old.jsonl",
                    "herdr.space": "sp-race",
                    "custom.tag": "keep-me"
                }
            })],
        );
        core_client.refresh_all().await.unwrap();

        // Between initial snapshot capture and label cleanup, simulate a replacement agent
        // starting and writing fresh SessionStart labels onto herdr-core via a separate connection.
        mock.state.lock().unwrap().inject_on_next_terminal_get = Some((
            "t-race".into(),
            json!({
                "address": "t-race",
                "program": { "key": "codex", "name": "codex", "shell": false, "agent": true },
                "foreground": { "name": "codex", "argv": ["codex"], "cwd": proj.to_string_lossy() },
                "app": "codex",
                "agent": "codex",
                "status": "idle",
                "cwd": proj.to_string_lossy(),
                "labels": {
                    "keep.agent": "codex",
                    "keep.session_id": "sid-replacement",
                    "keep.session_file": "/tmp/synthetic/replacement.jsonl",
                    "herdr.space": "sp-race",
                    "custom.tag": "keep-me"
                }
            }),
        ));

        let mut rstate = ReconcileState::default();
        rstate
            .prior_agent_by_term
            .insert("t-race".into(), "codex".into());

        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            dir.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;

        let st = mock.state.lock().unwrap();
        assert!(
            !st.calls.iter().any(|(m, _)| m == "terminal.label"),
            "reconciler must not erase replacement session labels when terminal changed mid-tick"
        );
        let mock_labels = st.terminals["t-race"]["labels"].as_object().unwrap();
        assert_eq!(
            mock_labels.get("keep.agent").and_then(|v| v.as_str()),
            Some("codex")
        );
        assert_eq!(
            mock_labels.get("keep.session_id").and_then(|v| v.as_str()),
            Some("sid-replacement")
        );
        assert_eq!(
            mock_labels
                .get("keep.session_file")
                .and_then(|v| v.as_str()),
            Some("/tmp/synthetic/replacement.jsonl")
        );
        assert_eq!(
            mock_labels.get("herdr.space").and_then(|v| v.as_str()),
            Some("sp-race")
        );
        assert_eq!(
            mock_labels.get("custom.tag").and_then(|v| v.as_str()),
            Some("keep-me")
        );
        assert!(!rstate.prior_agent_by_term.contains_key("t-race"));
        drop(st);
        drop(mock);
    }

    #[tokio::test]
    async fn only_the_handoff_of_a_local_thread_holds_its_updates() {
        const TAB: &str = "adopt:tb:t3";
        let dir = tempfile::TempDir::new().unwrap();
        let store = Arc::new(Store::open(&dir.path().join("state.db")).unwrap());
        let events = EventBus::new(64);
        let tab_locks = Arc::new(TabLockRegistry::new());
        let git_pr = Arc::new(GitPrWorker::new(
            Arc::clone(&store),
            events.clone(),
            Arc::new(|| "core-test".to_string()),
        ));
        let folder = dir.path().to_string_lossy().into_owned();
        let (_mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({
                "spaces": [{
                    "id": "sp",
                    "name": "Project",
                    "folder": folder,
                    "tabs": [{
                        "id": TAB,
                        "name": "Own",
                        "root": { "id": "p", "type": "block", "content": { "terminal": "t3" } }
                    }]
                }]
            }),
            vec![json!({
                "address": "t3",
                "program": { "key": "claude", "name": "claude", "shell": false, "agent": true },
                "agent": "claude",
                "status": "idle",
                "cwd": folder,
                "labels": {}
            })],
        );
        core_client.refresh_all().await.unwrap();
        for (src_machine, updated) in [("local", false), ("bee", true)] {
            store
                .upsert_handoff_transfer(&crate::protocol::domain::HandoffTransferView {
                    id: "h".into(),
                    src_tab_id: TAB.into(),
                    src_machine: src_machine.into(),
                    target_machine: "cee".into(),
                    status: "running".into(),
                    ..Default::default()
                })
                .unwrap();
            reconcile_local_once(
                &store,
                &core_client,
                &git_pr,
                &events,
                "core-test",
                dir.path(),
                false,
                &tab_locks,
                &mut ReconcileState::default(),
            )
            .await;
            let seen = store.get_session(TAB).unwrap().is_some();
            assert_eq!(seen, updated, "a handoff of the thread of {src_machine}");
        }
    }

    #[tokio::test]
    async fn worktree_of_a_lost_layout_survives_cleanup() {
        let dir = tempfile::TempDir::new().unwrap();
        let wt_base = dir.path().join("managed-wts");
        let repo = dir.path().join("repo");
        let wt = wt_base.join("repo/wt");
        std::fs::create_dir_all(&repo).unwrap();
        std::fs::create_dir_all(wt.parent().unwrap()).unwrap();
        for args in [
            &["init", "-q"][..],
            &[
                "-c",
                "user.email=qa@example.com",
                "-c",
                "user.name=QA",
                "commit",
                "--no-gpg-sign",
                "--allow-empty",
                "-q",
                "-m",
                "init",
            ],
            &["worktree", "add", "-q", "-b", "br", &wt.to_string_lossy()],
        ] {
            let out = std::process::Command::new("git")
                .args(args)
                .current_dir(&repo)
                .output();
            assert!(out.unwrap().status.success(), "{args:?}");
        }

        let store = Arc::new(Store::open_in_memory().unwrap());
        // The rules that remove most: every clean worktree of a settled or archived thread.
        let settings = json!({
            "worktreeBaseDir": wt_base.to_string_lossy(),
            "worktreeCleanup": {
                "mode": "custom", "worktreeOnClose": true, "worktreeOnDelete": true,
                "worktreeUnchanged": true, "worktreeKeepWhen": "uncommitted-changes"
            }
        });
        store
            .update_settings_patch(settings.as_object().unwrap())
            .unwrap();
        let events = EventBus::new(64);
        let tab_locks = Arc::new(TabLockRegistry::new());
        let git_pr = Arc::new(GitPrWorker::new(
            Arc::clone(&store),
            events.clone(),
            Arc::new(|| "core-test".to_string()),
        ));
        let dormant = json!({ "tabId": "tb-wt", "agent": "claude", "transcriptId": "sid",
            "cwd": wt.to_string_lossy() });
        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({ "spaces": [{ "id": "sp1", "name": "repo", "folder": wt.to_string_lossy(),
                "tabs": [{ "id": "tb-wt", "name": "wt", "root": { "id": "p1", "type": "block",
                    "content": { "mod": "keep-dormant", "props": { "tabId": "tb-wt", "snapshot": dormant } }
                } }] }] }),
            vec![],
        );
        core_client.refresh_all().await.unwrap();
        let mut row = seed_row("tb-wt", now_ms());
        row.workspace_folder = wt.to_string_lossy().into_owned();
        row.dormant = true;
        row.unloaded_at = Some(now_ms());
        row.snapshot = Some(serde_json::from_value(dormant).unwrap());
        store
            .upsert_session(&SessionAggregate::from_persisted_row(row))
            .unwrap();

        let mut rstate = ReconcileState::default();
        let mut candidates = Vec::new();
        for lost in [false, true, true] {
            if lost {
                let mut st = mock.state.lock().unwrap();
                st.hello_core_id = "core-new".into();
                st.doc = json!({ "spaces": [] });
                st.doc_version = 1;
            }
            core_client.refresh_all().await.unwrap();
            for first_missing in rstate.first_missing_at_by_tab.values_mut() {
                *first_missing -= 6_000;
            }
            let out = reconcile_local_once(
                &store,
                &core_client,
                &git_pr,
                &events,
                "core-test",
                dir.path(),
                true,
                &tab_locks,
                &mut rstate,
            )
            .await;
            candidates.extend(out.closed_worktree_candidates);
        }
        crate::workers::scheduler::cleanup_closed_session_worktrees(
            &store,
            &core_client,
            &tab_locks,
            &candidates,
        )
        .await;
        let coord = make_coord(&store, &events, &tab_locks);
        crate::workers::scheduler::run_storage_cleanup(&coord, &core_client, true).await;
        assert!(wt.exists());
        assert!(store.get_session("tb-wt").unwrap().unwrap().0.is_archived());
    }

    #[tokio::test]
    async fn orphan_close_emits_managed_worktree_cleanup_and_skips_explicit_delete_or_archived() {
        let dir = tempfile::TempDir::new().unwrap();
        let wt_base = dir.path().join("managed-wts");
        let repo = dir.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let run_g = |cwd: &Path, args: &[&str]| {
            let mut full = vec!["-c", "commit.gpgsign=false"];
            full.extend_from_slice(args);
            let o = std::process::Command::new("git")
                .args(&full)
                .current_dir(cwd)
                .output()
                .unwrap();
            assert!(
                o.status.success(),
                "{:?}: {}",
                args,
                String::from_utf8_lossy(&o.stderr)
            );
        };
        run_g(&repo, &["init", "-q"]);
        run_g(&repo, &["config", "user.email", "qa@example.com"]);
        run_g(&repo, &["config", "user.name", "QA"]);
        std::fs::write(repo.join("README.md"), "hi\n").unwrap();
        run_g(&repo, &["add", "."]);
        run_g(&repo, &["commit", "--no-gpg-sign", "-q", "-m", "init"]);

        let wt_close = wt_base.join("repo/wt-close");
        let wt_arch = wt_base.join("repo/wt-arch");
        let wt_del_off = wt_base.join("repo/wt-del-off");
        for (p, br) in [
            (&wt_close, "br-close"),
            (&wt_arch, "br-arch"),
            (&wt_del_off, "br-del-off"),
        ] {
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            run_g(
                &repo,
                &["worktree", "add", "-q", "-b", br, &p.to_string_lossy()],
            );
        }

        let store = Arc::new(Store::open(&dir.path().join("state.db")).unwrap());
        store
            .update_settings_patch(
                json!({ "worktreeBaseDir": wt_base.to_string_lossy() })
                    .as_object()
                    .unwrap(),
            )
            .unwrap();
        let events = EventBus::new(64);
        let tab_locks = Arc::new(TabLockRegistry::new());
        let git_pr = Arc::new(GitPrWorker::new(
            Arc::clone(&store),
            events.clone(),
            Arc::new(|| "core-test".to_string()),
        ));

        // Live tab in managed wt_close whose shell temporarily cd'd to /tmp
        let (mock, core_client) = crate::core_client::test_mock::MockCore::start(
            dir.path(),
            json!({
                "spaces": [{
                    "id": "sp-close",
                    "name": "repo",
                    "folder": wt_close.to_string_lossy(),
                    "tabs": [{
                        "id": "tb-close",
                        "name": "1",
                        "root": { "id": "p-close", "type": "block", "content": { "terminal": "t-close" } }
                    }]
                }]
            }),
            vec![json!({
                "address": "t-close",
                "program": { "key": "shell", "name": "zsh", "shell": true, "agent": false },
                "status": null,
                "cwd": dir.path().to_string_lossy(),
            })],
        );
        core_client.refresh_all().await.unwrap();

        let now = now_ms();
        let mut arch_row = seed_row("tb-arch", now - 20_000);
        arch_row.workspace_folder = wt_arch.to_string_lossy().into_owned();
        arch_row.shelf_state = "archived".into();
        arch_row.settled_at = Some(now - 10_000);
        arch_row.archived_at = Some(now - 10_000);
        store
            .upsert_session(&SessionAggregate::from_persisted_row(arch_row))
            .unwrap();

        let mut del_row = seed_row("tb-del-off", now - 20_000);
        del_row.workspace_folder = wt_del_off.to_string_lossy().into_owned();
        store
            .upsert_session(&SessionAggregate::from_persisted_row(del_row))
            .unwrap();
        // Simulate explicit session.delete (with worktreeOnDelete=false -> deleted_tabs tombstone exists)
        store.delete_session("tb-del-off").unwrap();

        let mut rstate = ReconcileState::default();
        let out1 = reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            dir.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        assert!(out1.closed_worktree_candidates.is_empty());
        let (close_sess, _) = store.get_session("tb-close").unwrap().unwrap();
        assert_eq!(
            normalize_folder(close_sess.workspace_folder()),
            normalize_folder(&wt_close.to_string_lossy()),
            "managed sp.folder anchors workspace_folder even if shell cd'd elsewhere"
        );

        // User closes the tab directly (e.g. Cmd+W / exit)
        {
            let mut st = mock.state.lock().unwrap();
            st.doc = json!({ "spaces": [] });
            st.doc_version += 1;
            st.terminals.clear();
        }
        core_client.refresh_all().await.unwrap();

        // Tick at t=0 of disappearance -> grace period, not pruned yet
        let out2 = reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            dir.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        assert!(out2.closed_worktree_candidates.is_empty());
        assert!(store.get_session("tb-close").unwrap().is_some());
        assert!(wt_close.exists());

        // Backdate past 5s grace -> orphan pruned and candidate emitted only for tb-close
        if let Some(ts) = rstate.first_missing_at_by_tab.get_mut("tb-close") {
            *ts -= 6_000;
        }
        let out3 = reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            dir.path(),
            false,
            &tab_locks,
            &mut rstate,
        )
        .await;
        assert!(store.get_session("tb-close").unwrap().is_none());
        assert!(store.get_session("tb-arch").unwrap().is_some());
        assert_eq!(out3.closed_worktree_candidates.len(), 1);
        assert_eq!(out3.closed_worktree_candidates[0].tab_id, "tb-close");

        let cleanup_res = crate::workers::scheduler::cleanup_closed_session_worktrees(
            &store,
            &core_client,
            &tab_locks,
            &out3.closed_worktree_candidates,
        )
        .await;
        assert_eq!(cleanup_res, vec![("tb-close".into(), true, "removed")]);
        assert!(!wt_close.exists());
        assert!(wt_arch.exists(), "archived session worktree must remain");
        assert!(
            wt_del_off.exists(),
            "explicitly deleted session worktree must not be bypassed by orphan prune"
        );
    }
}
