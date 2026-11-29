use crate::config::home_dir;
use crate::core_client::{CoreClient, CorePane, CoreSpace, CoreTab, CoreTerminal};
use crate::protocol::domain::{DomainEvent, ProjectRecord, ThreadRecord, ThreadSnapshot};
use crate::protocol::EventBus;
use crate::store::{now_ms, Store};
use crate::workers::fs_api::detect_project_favicon;
use crate::workers::git_pr::GitPrWorker;
use crate::workers::scheduler::DeadlineEvalCtx;
use crate::workers::sessions::{
    clean_display_path, clean_harness_title, detect_agent_kind, discover_session, expand_tilde,
    read_agy_conversation_meta, read_session_jsonl_title,
};
use futures_util::future::join_all;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::Path;
use tracing::Instrument;

#[derive(Default)]
pub struct ReconcileState {
    pub last_git_sweep_at: i64,
    pub tab_enrich_checked_at: HashMap<String, i64>,
    pub agy_meta_cache: HashMap<(String, String, String), (i64, String)>,
    pub session_probe_cache: HashMap<(String, String), (i64, String)>,
}

pub struct ReconcileOutcome {
    pub shared_ctx: Option<DeadlineEvalCtx>,
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
enum TitleProbeKey {
    Agy {
        cwd: String,
        sid: String,
        space_folder: String,
    },
    JsonlFile {
        ag_kind: String,
        file: String,
        cwd: String,
        space_folder: String,
    },
    DiscoverAndJsonl {
        ag_kind: String,
        cwd: String,
        space_folder: String,
    },
}

struct PendingEnrichTask {
    tab_id: String,
    key: TitleProbeKey,
    ag_kind: String,
}

const PROJECT_PALETTE: &[&str] = &[
    "#3B82F6", "#10B981", "#F59E0B", "#EC4899", "#8B5CF6", "#06B6D4", "#EF4444", "#84CC16",
    "#F97316", "#6366F1", "#14B8A6", "#D946EF",
];

pub fn pick_distinct_color(existing: &[String], seed: &str) -> String {
    let used: HashSet<String> = existing.iter().map(|s| s.to_uppercase()).collect();
    for &c in PROJECT_PALETTE {
        if !used.contains(&c.to_uppercase()) {
            return c.to_string();
        }
    }
    let idx = seed
        .bytes()
        .fold(0usize, |acc, b| acc.wrapping_add(b as usize))
        % PROJECT_PALETTE.len();
    PROJECT_PALETTE[idx].to_string()
}

#[allow(dead_code)]
pub fn normalize_tab_id(tab_id: &str) -> String {
    if let Some((_, right)) = tab_id.split_once('/') {
        right.to_string()
    } else {
        tab_id.to_string()
    }
}

pub fn normalize_folder(p: &str) -> String {
    let tr = p.trim();
    if tr.len() > 1 {
        tr.trim_end_matches('/').to_string()
    } else {
        tr.to_string()
    }
}

pub fn is_home_folder(folder: &str) -> bool {
    let home = clean_display_path(&home_dir());
    let norm = normalize_folder(folder);
    !norm.is_empty() && norm == normalize_folder(&home)
}

pub fn is_scratch_folder(folder: &str, settings: &serde_json::Map<String, Value>) -> bool {
    let norm = normalize_folder(folder);
    if norm.is_empty() {
        return false;
    }
    if norm.contains("/.herdr/scratch/") || norm.ends_with("/.herdr/scratch") {
        return true;
    }
    if let Some(sb) = settings.get("scratchBaseDir").and_then(|v| v.as_str()) {
        let exp = normalize_folder(&clean_display_path(&expand_tilde(sb)));
        if !exp.is_empty() && (norm == exp || norm.starts_with(&format!("{}/", exp))) {
            return true;
        }
    }
    false
}

pub fn is_auto_tab_placeholder(name: &str, space_name: &str) -> bool {
    let tr = name.trim();
    if tr.is_empty() || tr == space_name {
        return true;
    }
    if let Some(rest) = tr.strip_prefix("Thread ") {
        if !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit()) {
            return true;
        }
    }
    false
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
        "pending_approval" | "blocked" | "approval" => "pending_approval".into(),
        "awaiting_input" | "waiting" | "input" => "awaiting_input".into(),
        "failed" | "error" => "failed".into(),
        "plan_ready" | "plan" => "plan_ready".into(),
        "completed" | "done" => "completed".into(),
        _ => "idle".into(),
    }
}

pub fn pick_highest_status(
    tab_panes: &[&CorePane],
    terms: &BTreeMap<String, CoreTerminal>,
    tab: &CoreTab,
) -> (String, i64, Option<String>, Option<i64>) {
    let rank = |s: &str| match s {
        "pending_approval" => 6,
        "awaiting_input" => 5,
        "working" => 4,
        "failed" => 3,
        "plan_ready" => 2,
        "completed" => 1,
        _ => 0,
    };
    let mut best = "idle".to_string();
    let mut max_turn: i64 = 0;
    let mut best_agent: Option<String> = None;
    let mut working_since = tab.working_since;

    for p in tab_panes {
        let t = p.terminal.as_ref().and_then(|addr| terms.get(addr));
        let ns = normalize_pane_status(Some(p), t);
        if rank(&ns) > rank(&best) {
            best = ns;
        }
        if let Some(term) = t {
            if term.turn > max_turn {
                max_turn = term.turn;
            }
            if best_agent.is_none() {
                let lbl = term
                    .labels
                    .get("keep.agent")
                    .map(|s| s.as_str())
                    .unwrap_or("");
                let cand = detect_agent_kind(lbl);
                if !cand.is_empty() && cand != "shell" {
                    best_agent = Some(cand);
                } else {
                    let from_prog = detect_agent_kind(&term.program);
                    if !from_prog.is_empty() {
                        best_agent = Some(from_prog);
                    }
                }
            }
            if working_since.is_none() {
                working_since = term.working_since;
            }
        }
    }
    (best, max_turn, best_agent, working_since)
}

#[allow(clippy::too_many_arguments)]
pub async fn reconcile_local_once(
    store: &Store,
    core_client: &CoreClient,
    git_pr: &GitPrWorker,
    events: &EventBus,
    core_id: &str,
    app_home: &Path,
    force_git: bool,
    state: &mut ReconcileState,
) -> ReconcileOutcome {
    let span = tracing::info_span!(
        "worker.reconciler.run",
        force_git = force_git,
        spaces = tracing::field::Empty,
        tabs = tracing::field::Empty,
        threads_written = tracing::field::Empty,
        finished_tabs = tracing::field::Empty
    );
    async move {
        let now = now_ms();
        let snap = core_client.snapshot().await;
        let settings = store.get_settings_map().unwrap_or_default();
        let mut cur_threads = store.list_threads().unwrap_or_default();
        let mut cur_projects = store.list_projects().unwrap_or_default();
        let git_cache = store.list_git_cache().unwrap_or_default();
        let mut local_spaces = 0_i64;
        let mut total_tabs = 0_i64;
        let mut threads_written = 0_i64;

        let hysteresis_ms = settings
            .get("workingHysteresisMs")
            .and_then(|v| v.as_i64())
            .unwrap_or(2000)
            .max(0);
        let poll_secs = settings
            .get("prPollSeconds")
            .and_then(|v| v.as_i64())
            .unwrap_or(60)
            .clamp(10, 3600);

        let mut panes_by_tab: HashMap<String, Vec<&CorePane>> = HashMap::new();
        for p in &snap.panes {
            panes_by_tab.entry(p.tab.clone()).or_default().push(p);
        }

        let mut folders_to_refresh = Vec::new();
        let mut finished_tabs = Vec::new();
        let mut active_tab_ids = HashSet::new();
        let mut pending_enrich = Vec::new();

        // Only reconcile local spaces on this daemon (remote machines own their own SQLite)
        for sp in &snap.spaces {
            if sp.machine.is_some() {
                continue;
            }
            local_spaces += 1;
            if !sp.folder.is_empty() {
                folders_to_refresh.push(sp.folder.clone());
            }

            // Auto-register project when folder is a real local workspace directory
            let norm_sp_folder = normalize_folder(&sp.folder);
            if !norm_sp_folder.is_empty()
                && !is_scratch_folder(&norm_sp_folder, &settings)
                && sp.name != "No project"
            {
                let gi = git_cache.get(&format!("local::{}", norm_sp_folder));
                let allow_home = gi
                    .map(|g| g.is_git || g.common_dir.is_some())
                    .unwrap_or(false);
                if !is_home_folder(&norm_sp_folder) || allow_home {
                    let pkey = format!("local::{}", norm_sp_folder);
                    if !cur_projects.contains_key(&pkey) {
                        let existing_colors: Vec<String> = cur_projects
                            .values()
                            .filter_map(|p| p.color.clone())
                            .collect();
                        let name = if !sp.name.trim().is_empty() {
                            sp.name.trim().to_string()
                        } else {
                            Path::new(&norm_sp_folder)
                                .file_name()
                                .and_then(|n| n.to_str())
                                .unwrap_or("Project")
                                .to_string()
                        };
                        let rec = ProjectRecord {
                            key: pkey.clone(),
                            folder: norm_sp_folder.clone(),
                            machine: None,
                            name,
                            custom_name: false,
                            color: Some(pick_distinct_color(&existing_colors, &norm_sp_folder)),
                            custom_color: false,
                            favicon_path: detect_project_favicon(&norm_sp_folder, app_home),
                            favicon_checked_at: now,
                            sort_order: cur_projects.len() as i32,
                            created_at: now,
                            updated_at: now,
                            archived_at: None,
                        };
                        if let Ok((_, ev)) = store.upsert_project(&rec) {
                            cur_projects.insert(pkey, rec);
                            let _ = events.send(DomainEvent::StatePatch {
                                core_id: core_id.to_string(),
                                machine: None,
                                seq: ev.seq,
                                kind: ev.kind,
                                entity_id: ev.entity_id,
                                payload: ev.payload,
                            });
                        }
                    }
                }
            }

            for tab in &sp.tabs {
                total_tabs += 1;
                active_tab_ids.insert(tab.id.clone());
                let tab_panes = panes_by_tab
                    .get(&tab.id)
                    .map(|v| v.as_slice())
                    .unwrap_or(&[]);
                let (status, max_turn, best_agent, work_since) =
                    pick_highest_status(tab_panes, &snap.terminals, tab);
                let cur_tab_name = if tab.named {
                    tab.name.trim().to_string()
                } else {
                    String::new()
                };

                // Pane title extraction
                let mut live_pane_title = String::new();
                for p in tab_panes {
                    let t = p
                        .terminal
                        .as_ref()
                        .and_then(|addr| snap.terminals.get(addr));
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
                    let cwd = if p.cwd.is_empty() { &sp.folder } else { &p.cwd };
                    let cleaned = clean_harness_title(raw_t, cwd, &sp.folder);
                    if !cleaned.is_empty() {
                        live_pane_title = cleaned;
                        break;
                    }
                }

                if let Some(existing) = cur_threads.get(&tab.id).cloned() {
                    let mut next = existing;
                    let mut dirty = false;

                    if next.space_id != sp.id {
                        next.space_id = sp.id.clone();
                        dirty = true;
                    }

                    // Title state machine
                    if !cur_tab_name.is_empty()
                        && cur_tab_name != next._last_seen_tab_name
                        && !is_auto_tab_placeholder(&cur_tab_name, &sp.name)
                    {
                        next.title_source = "manual".into();
                        if next.title != cur_tab_name {
                            next.title = cur_tab_name.clone();
                        }
                        next._last_seen_tab_name = cur_tab_name.clone();
                        dirty = true;
                    } else if cur_tab_name != next._last_seen_tab_name {
                        next._last_seen_tab_name = cur_tab_name.clone();
                        dirty = true;
                    }

                    if next.title_source != "manual" {
                        let fallback = if !cur_tab_name.is_empty() {
                            cur_tab_name.clone()
                        } else if !sp.name.is_empty() && sp.name != "No project" {
                            sp.name.clone()
                        } else {
                            format!("Thread {}", tab.index)
                        };
                        let desired = if !live_pane_title.is_empty() {
                            live_pane_title.clone()
                        } else if !next.jsonl_title.is_empty() {
                            next.jsonl_title.clone()
                        } else {
                            fallback
                        };
                        if next.title != desired {
                            next.title = desired;
                            dirty = true;
                        }
                    }

                    // Working hysteresis & transitions
                    if status == "working" {
                        if next.last_status != "working" {
                            next.working_since = Some(work_since.unwrap_or(now));
                            next.settled_while_working = false;
                            dirty = true;
                        }
                        if next.working_left_at.is_some() {
                            next.working_left_at = None;
                            dirty = true;
                        }
                        if next.last_status != "working" {
                            next.last_status = "working".into();
                            dirty = true;
                        }
                    } else if next.last_status == "working" {
                        if next.working_left_at.is_none() {
                            next.working_left_at = Some(now);
                            dirty = true;
                        }
                        let left_at = next.working_left_at.unwrap_or(now);
                        if now - left_at >= hysteresis_ms {
                            next.last_status = status.clone();
                            next.working_since = None;
                            next.working_left_at = None;
                            next.last_activity_at = now;
                            finished_tabs.push((tab.id.clone(), sp.folder.clone()));
                            if !tab.active {
                                next.unread = true;
                            }
                            dirty = true;
                        }
                    } else if next.last_status != status {
                        next.last_status = status.clone();
                        next.last_activity_at = now;
                        dirty = true;
                    }

                    if max_turn > next.last_turn {
                        next.last_turn = max_turn;
                        next.last_activity_at = now;
                        if tab.active {
                            next.seen_turn = max_turn;
                        } else {
                            next.unread = true;
                        }
                        dirty = true;
                    }
                    if tab.active && next.unread {
                        next.unread = false;
                        next.seen_turn = next.last_turn;
                        dirty = true;
                    }

                    // Clear dormant flag when a live terminal re-attaches
                    let has_live_term = tab_panes.iter().any(|p| p.terminal.is_some());
                    if has_live_term && next.unloaded {
                        next.unloaded = false;
                        next.dormant_pane_synced = true;
                        dirty = true;
                    }

                    // Enqueue lazy JSONL / AGY title enrichment (throttled in memory, skipping shells)
                    if next.title_source != "manual" && live_pane_title.is_empty() {
                        if let Some(ref ag_kind) = best_agent {
                            if ag_kind != "shell" {
                                let last_checked = state
                                    .tab_enrich_checked_at
                                    .get(&tab.id)
                                    .copied()
                                    .unwrap_or(next.jsonl_title_checked_at);
                                if now - last_checked >= 15_000 {
                                    let tab_cwd = next
                                        .snapshot
                                        .as_ref()
                                        .map(|s| s.cwd.clone())
                                        .or_else(|| {
                                            tab_panes
                                                .iter()
                                                .find(|p| !p.cwd.is_empty())
                                                .map(|p| p.cwd.clone())
                                        })
                                        .unwrap_or_else(|| sp.folder.clone());
                                    let lead_term = tab_panes.iter().find_map(|p| {
                                        p.terminal.as_ref().and_then(|a| snap.terminals.get(a))
                                    });
                                    let sid = lead_term
                                        .and_then(|t| t.labels.get("keep.session_id"))
                                        .cloned()
                                        .or_else(|| {
                                            next.snapshot.as_ref().map(|s| s.session_id.clone())
                                        })
                                        .unwrap_or_default();
                                    let sfile = lead_term
                                        .and_then(|t| t.labels.get("keep.session_file"))
                                        .cloned()
                                        .or_else(|| {
                                            next.snapshot.as_ref().map(|s| s.session_file.clone())
                                        })
                                        .unwrap_or_default();
                                    let key = if ag_kind == "agy" {
                                        Some(TitleProbeKey::Agy {
                                            cwd: tab_cwd,
                                            sid,
                                            space_folder: sp.folder.clone(),
                                        })
                                    } else if !sfile.is_empty() {
                                        Some(TitleProbeKey::JsonlFile {
                                            ag_kind: ag_kind.clone(),
                                            file: sfile,
                                            cwd: tab_cwd,
                                            space_folder: sp.folder.clone(),
                                        })
                                    } else if !tab_cwd.is_empty() {
                                        let disc_at = state
                                            .session_probe_cache
                                            .get(&(ag_kind.clone(), tab_cwd.clone()))
                                            .map(|(ts, _)| *ts)
                                            .unwrap_or(next.session_discovery_checked_at);
                                        if now - disc_at >= 30_000 {
                                            Some(TitleProbeKey::DiscoverAndJsonl {
                                                ag_kind: ag_kind.clone(),
                                                cwd: tab_cwd,
                                                space_folder: sp.folder.clone(),
                                            })
                                        } else if let Some((_, cached_file)) = state
                                            .session_probe_cache
                                            .get(&(ag_kind.clone(), tab_cwd.clone()))
                                        {
                                            if !cached_file.is_empty() {
                                                Some(TitleProbeKey::JsonlFile {
                                                    ag_kind: ag_kind.clone(),
                                                    file: cached_file.clone(),
                                                    cwd: tab_cwd,
                                                    space_folder: sp.folder.clone(),
                                                })
                                            } else {
                                                None
                                            }
                                        } else {
                                            None
                                        }
                                    } else {
                                        None
                                    };
                                    state.tab_enrich_checked_at.insert(tab.id.clone(), now);
                                    if let Some(k) = key {
                                        pending_enrich.push(PendingEnrichTask {
                                            tab_id: tab.id.clone(),
                                            key: k,
                                            ag_kind: ag_kind.clone(),
                                        });
                                    }
                                }
                            }
                        }
                    }

                    if dirty {
                        next.updated_at = now;
                        if let Ok(ev) = store.upsert_thread(&next) {
                            threads_written += 1;
                            cur_threads.insert(next.id.clone(), next);
                            let _ = events.send(DomainEvent::StatePatch {
                                core_id: core_id.to_string(),
                                machine: None,
                                seq: ev.seq,
                                kind: ev.kind,
                                entity_id: ev.entity_id,
                                payload: ev.payload,
                            });
                        }
                    }
                } else {
                    let init_manual = !cur_tab_name.is_empty()
                        && !is_auto_tab_placeholder(&cur_tab_name, &sp.name);
                    let init_title = if init_manual {
                        cur_tab_name.clone()
                    } else if !live_pane_title.is_empty() {
                        live_pane_title
                    } else if !cur_tab_name.is_empty() {
                        cur_tab_name.clone()
                    } else if !sp.name.is_empty() && sp.name != "No project" {
                        sp.name.clone()
                    } else {
                        format!("Thread {}", tab.index)
                    };

                    let rec = ThreadRecord {
                        id: tab.id.clone(),
                        space_id: sp.id.clone(),
                        title: init_title,
                        title_source: if init_manual { "manual" } else { "auto" }.into(),
                        _last_seen_tab_name: cur_tab_name,
                        jsonl_title: String::new(),
                        jsonl_title_checked_at: 0,
                        session_discovery_checked_at: 0,
                        created_at: now,
                        updated_at: now,
                        last_activity_at: tab.changed_at.unwrap_or(now),
                        last_status: status.clone(),
                        working_since: if status == "working" {
                            work_since.or(Some(now))
                        } else {
                            None
                        },
                        working_left_at: None,
                        settled: tab.settled,
                        settled_at: tab
                            .settled_at
                            .or(if tab.settled { Some(now) } else { None }),
                        settled_reason: if tab.settled {
                            Some("herdr".into())
                        } else {
                            None
                        },
                        settled_while_working: false,
                        snoozed_until: None,
                        snoozed_at: None,
                        woke_from_snooze: false,
                        pinned_at: None,
                        archived_at: None,
                        seen_turn: if tab.active { max_turn } else { 0 },
                        last_turn: max_turn,
                        unread: false,
                        unloaded: false,
                        unloaded_at: None,
                        dormant_pane_synced: true,
                        pending_close_panes: vec![],
                        snapshot: None,
                    };
                    if let Ok(ev) = store.upsert_thread(&rec) {
                        threads_written += 1;
                        cur_threads.insert(rec.id.clone(), rec);
                        let _ = events.send(DomainEvent::StatePatch {
                            core_id: core_id.to_string(),
                            machine: None,
                            seq: ev.seq,
                            kind: ev.kind,
                            entity_id: ev.entity_id,
                            payload: ev.payload,
                        });
                    }
                }
            }
        }

        // Prune in-memory reconciler maps
        state
            .tab_enrich_checked_at
            .retain(|k, _| active_tab_ids.contains(k));
        state
            .agy_meta_cache
            .retain(|_, (ts, _)| now - *ts < 300_000);
        state
            .session_probe_cache
            .retain(|_, (ts, _)| now - *ts < 300_000);

        // Execute deduplicated blocking title probes off Tokio worker threads
        let mut did_enrich_io = false;
        if !pending_enrich.is_empty() {
            type ProbeResultEntry = (String, Option<(String, String, String)>);
            let mut uniq_probes: BTreeSet<TitleProbeKey> = BTreeSet::new();
            let mut probe_results: HashMap<TitleProbeKey, ProbeResultEntry> = HashMap::new();
            for task in &pending_enrich {
                if let TitleProbeKey::Agy {
                    cwd,
                    sid,
                    space_folder,
                } = &task.key
                {
                    if let Some((ts, title)) =
                        state
                            .agy_meta_cache
                            .get(&(cwd.clone(), sid.clone(), space_folder.clone()))
                    {
                        if now - *ts < 15_000 {
                            probe_results.insert(task.key.clone(), (title.clone(), None));
                            continue;
                        }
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
                        } => {
                            let enrich_span = tracing::info_span!(
                                "worker.reconciler.title_enrich",
                                agent = "agy",
                                found_title = tracing::field::Empty
                            );
                            let _g = enrich_span.enter();
                            let clean = read_agy_conversation_meta(&cwd, &sid)
                                .map(|meta| clean_harness_title(&meta.title, &cwd, &space_folder))
                                .unwrap_or_default();
                            enrich_span.record("found_title", !clean.is_empty());
                            (k_out, clean, None)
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
                            (k_out, clean, None)
                        }
                        TitleProbeKey::DiscoverAndJsonl {
                            ag_kind,
                            cwd,
                            space_folder,
                        } => {
                            let enrich_span = tracing::info_span!(
                                "worker.reconciler.title_enrich",
                                agent = %ag_kind,
                                found_title = tracing::field::Empty
                            );
                            let _g = enrich_span.enter();
                            let eff_file = discover_session(&ag_kind, &cwd).session_file;
                            let clean = if !eff_file.is_empty() {
                                let raw_title = read_session_jsonl_title(&ag_kind, &eff_file);
                                clean_harness_title(&raw_title, &cwd, &space_folder)
                            } else {
                                String::new()
                            };
                            enrich_span.record("found_title", !clean.is_empty());
                            (k_out, clean, Some((ag_kind, cwd, eff_file)))
                        }
                    })
                });

                for (key, clean, disc_opt) in join_all(probe_futs).await.into_iter().flatten() {
                    if let TitleProbeKey::Agy {
                        ref cwd,
                        ref sid,
                        ref space_folder,
                    } = key
                    {
                        state.agy_meta_cache.insert(
                            (cwd.clone(), sid.clone(), space_folder.clone()),
                            (now, clean.clone()),
                        );
                    }
                    if let Some((ag, dcwd, sfile)) = disc_opt {
                        state.session_probe_cache.insert((ag, dcwd), (now, sfile));
                    }
                    probe_results.insert(key, (clean, None));
                }
            }

            let has_hits = pending_enrich.iter().any(|t| {
                probe_results
                    .get(&t.key)
                    .is_some_and(|(s, _)| !s.is_empty())
            });
            if has_hits {
                let fresh_snap = core_client.snapshot().await;
                let mut fresh_panes_by_tab: HashMap<&str, Vec<&CorePane>> = HashMap::new();
                for p in &fresh_snap.panes {
                    fresh_panes_by_tab
                        .entry(p.tab.as_str())
                        .or_default()
                        .push(p);
                }
                let space_folder_by_id: HashMap<&str, &str> = fresh_snap
                    .spaces
                    .iter()
                    .map(|s| (s.id.as_str(), s.folder.as_str()))
                    .collect();

                for task in pending_enrich {
                    let Some((clean, _)) = probe_results.get(&task.key) else {
                        continue;
                    };
                    if clean.is_empty() {
                        continue;
                    }
                    let _ = &task.ag_kind;
                    let Ok(Some(mut fresh_rec)) = store.get_thread(&task.tab_id) else {
                        continue;
                    };
                    if fresh_rec.title_source == "manual" {
                        continue;
                    }
                    let sp_folder = space_folder_by_id
                        .get(fresh_rec.space_id.as_str())
                        .copied()
                        .unwrap_or("");
                    let mut live_now = String::new();
                    if let Some(tpanes) = fresh_panes_by_tab.get(task.tab_id.as_str()) {
                        for p in tpanes {
                            let t = p
                                .terminal
                                .as_ref()
                                .and_then(|a| fresh_snap.terminals.get(a));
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
                            let cwd = if p.cwd.is_empty() {
                                sp_folder
                            } else {
                                p.cwd.as_str()
                            };
                            let cleaned_live = clean_harness_title(raw_t, cwd, sp_folder);
                            if !cleaned_live.is_empty() {
                                live_now = cleaned_live;
                                break;
                            }
                        }
                    }
                    if !live_now.is_empty() {
                        continue;
                    }
                    if fresh_rec.title != *clean || fresh_rec.jsonl_title != *clean {
                        fresh_rec.jsonl_title = clean.clone();
                        fresh_rec.title = clean.clone();
                        fresh_rec.jsonl_title_checked_at = now;
                        fresh_rec.updated_at = now;
                        if let Ok(ev) = store.upsert_thread(&fresh_rec) {
                            threads_written += 1;
                            cur_threads.insert(fresh_rec.id.clone(), fresh_rec);
                            let _ = events.send(DomainEvent::StatePatch {
                                core_id: core_id.to_string(),
                                machine: None,
                                seq: ev.seq,
                                kind: ev.kind,
                                entity_id: ev.entity_id,
                                payload: ev.payload,
                            });
                        }
                    }
                }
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
                let mut pr_pairs: BTreeSet<(String, String)> = BTreeSet::new();
                for entry in fg_results.into_iter().flatten() {
                    let (gi, changed) = entry;
                    if changed {
                        total_gc += 1;
                    }
                    if gi.is_git {
                        if let Some(ref br) = gi.branch {
                            if !br.is_empty() && br != "main" && br != "master" {
                                pr_pairs.insert((gi.root, br.clone()));
                            }
                        }
                    }
                }
                if !pr_pairs.is_empty() {
                    let pr_results = join_all(pr_pairs.iter().map(|(root, br)| {
                        git_pr.refresh_pr_for_branch_detailed(
                            store, events, core_id, root, br, poll_secs, force_git,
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

        tracing::Span::current().record("spaces", local_spaces);
        tracing::Span::current().record("tabs", total_tabs);
        tracing::Span::current().record("threads_written", threads_written);
        tracing::Span::current().record("finished_tabs", finished_tabs.len() as i64);
        let shared_ctx = if !did_git_pr_io && !did_enrich_io {
            Some(DeadlineEvalCtx {
                snap,
                settings,
                threads: cur_threads,
                git_cache,
            })
        } else {
            None
        };
        ReconcileOutcome { shared_ctx }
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

pub fn build_resume_command(snapshot: &ThreadSnapshot, app_home: &Path) -> Vec<String> {
    let agent = if snapshot.agent.is_empty() {
        "shell"
    } else {
        snapshot.agent.as_str()
    };
    let sid = snapshot.session_id.as_str();
    let sfile = snapshot.session_file.as_str();
    let cwd = if snapshot.cwd.is_empty() {
        clean_display_path(&home_dir())
    } else {
        snapshot.cwd.clone()
    };
    let plugin_dir = clean_display_path(&app_home.join("agent-hooks/claude-plugin"));

    let mut agent_argv: Option<Vec<String>> = None;
    match agent {
        "agy" => {
            agent_argv = Some(if !sid.is_empty() {
                vec!["agy".into(), "--conversation".into(), sid.into()]
            } else {
                vec!["agy".into(), "--continue".into()]
            });
        }
        "claude" => {
            let mut v = vec!["claude".into(), "--plugin-dir".into(), plugin_dir];
            if snapshot.session_file_exists && !sid.is_empty() {
                v.push("--resume".into());
                v.push(sid.into());
            }
            agent_argv = Some(v);
        }
        "codex" => {
            let mut v = vec!["codex".into(), "--no-daemon".into()];
            if snapshot.session_file_exists && !sid.is_empty() {
                v.push("resume".into());
                v.push(sid.into());
            }
            agent_argv = Some(v);
        }
        "omp" => {
            agent_argv = Some(if snapshot.session_file_exists && !sfile.is_empty() {
                vec!["omp".into(), format!("--resume={}", sfile)]
            } else {
                vec!["omp".into()]
            });
        }
        "omo" => {
            agent_argv = Some(if snapshot.session_file_exists && !sfile.is_empty() {
                vec!["omo".into(), "--session".into(), sfile.into()]
            } else {
                vec!["omo".into()]
            });
        }
        _ => {}
    }

    wrap_resume_command(cwd, agent_argv)
}

pub async fn unload_local_thread(
    store: &Store,
    core_client: &CoreClient,
    events: &EventBus,
    core_id: &str,
    tab_id: &str,
    force_allow_active: bool,
) -> bool {
    let span = tracing::info_span!("worker.reconciler.unload_thread");
    async move {
        let snap = core_client.snapshot().await;
        let tab_panes: Vec<&CorePane> = snap.panes.iter().filter(|p| p.tab == tab_id).collect();
        let term_panes: Vec<&CorePane> = tab_panes
            .iter()
            .copied()
            .filter(|p| p.terminal.is_some())
            .collect();
        if term_panes.is_empty() {
            return false;
        }

        if !force_allow_active {
            for p in &term_panes {
                let t = p.terminal.as_ref().and_then(|a| snap.terminals.get(a));
                let ns = normalize_pane_status(Some(p), t);
                if matches!(
                    ns.as_str(),
                    "working" | "pending_approval" | "awaiting_input"
                ) {
                    return false;
                }
            }
        }

        let lead_pane = term_panes[0];
        let lead_addr = match lead_pane.terminal.as_ref() {
            Some(a) => a,
            None => return false,
        };
        let lead_term = snap.terminals.get(lead_addr);
        let space_obj: Option<&CoreSpace> = snap
            .spaces
            .iter()
            .find(|sp| sp.tabs.iter().any(|t| t.id == tab_id));

        let hc_detail = core_client.get_terminal(lead_addr).await.ok();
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

        let cwd = if !lead_pane.cwd.is_empty() {
            lead_pane.cwd.clone()
        } else if let Some(s) = hc_detail
            .as_ref()
            .and_then(|d| d.get("cwd"))
            .and_then(|v| v.as_str())
        {
            s.to_string()
        } else if let Some(sp) = space_obj {
            if !sp.folder.is_empty() {
                sp.folder.clone()
            } else {
                clean_display_path(&home_dir())
            }
        } else {
            clean_display_path(&home_dir())
        };

        let git_cache = store.list_git_cache().unwrap_or_default();
        let gi = git_cache.get(&format!("local::{}", cwd));
        let branch = lead_pane
            .branch
            .clone()
            .or_else(|| gi.and_then(|g| g.branch.clone()));

        let mut agent_kind = [
            labels.get("keep.agent").map(|s| s.as_str()).unwrap_or(""),
            lead_pane.program.as_str(),
            lead_pane.app.as_str(),
            hc_detail
                .as_ref()
                .and_then(|d| d.get("agent"))
                .and_then(|v| v.as_str())
                .unwrap_or(""),
        ]
        .iter()
        .map(|raw| detect_agent_kind(raw))
        .find(|k| !k.is_empty() && k != "shell")
        .unwrap_or_else(|| "shell".to_string());

        let mut session_id = labels.get("keep.session_id").cloned().unwrap_or_default();
        let mut session_file = labels.get("keep.session_file").cloned().unwrap_or_default();
        let mut session_file_exists =
            !session_file.is_empty() && expand_tilde(&session_file).is_file();

        if !session_file_exists && agent_kind != "shell" {
            let disc = discover_session(&agent_kind, &cwd);
            if session_id.is_empty() && !disc.session_id.is_empty() {
                session_id = disc.session_id;
            }
            if !disc.session_file.is_empty() && expand_tilde(&disc.session_file).is_file() {
                session_file = disc.session_file;
                session_file_exists = true;
            }
            if agent_kind == "agy" && !disc.title.is_empty() {
                let _ = disc.title;
            }
        }

        let raw_screen = core_client
            .read_terminal(lead_addr, 28)
            .await
            .unwrap_or_default();
        let preview_lines: Vec<String> = raw_screen
            .lines()
            .map(|l| l.trim_end().to_string())
            .filter(|l| !l.trim().is_empty())
            .rev()
            .take(14)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();

        let settings = store.get_settings_map().unwrap_or_default();
        let existing = store.get_thread(tab_id).ok().flatten();
        let is_scratch = is_scratch_folder(&cwd, &settings)
            || (is_home_folder(&cwd) && !gi.map(|g| g.is_git).unwrap_or(false))
            || space_obj.map(|s| s.name == "No project").unwrap_or(false)
            || existing
                .as_ref()
                .and_then(|m| m.snapshot.as_ref().map(|s| s.is_scratch))
                .unwrap_or(false);

        if agent_kind.is_empty() {
            agent_kind = "shell".into();
        }

        let now = now_ms();
        let title = existing
            .as_ref()
            .map(|m| m.title.clone())
            .filter(|s| !s.is_empty())
            .or_else(|| space_obj.map(|s| s.name.clone()))
            .unwrap_or_else(|| "Thread".to_string());

        let snapshot = ThreadSnapshot {
            tab_id: tab_id.to_string(),
            agent: agent_kind,
            machine: None,
            session_id,
            session_file,
            session_file_exists,
            cwd,
            branch,
            is_scratch,
            title: title.clone(),
            preview_lines,
            captured_at: now,
        };

        let mut rec = existing.unwrap_or_else(|| ThreadRecord {
            id: tab_id.to_string(),
            space_id: space_obj.map(|s| s.id.clone()).unwrap_or_default(),
            title,
            title_source: "auto".into(),
            _last_seen_tab_name: String::new(),
            jsonl_title: String::new(),
            jsonl_title_checked_at: 0,
            session_discovery_checked_at: 0,
            created_at: now,
            updated_at: now,
            last_activity_at: now,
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
            seen_turn: 0,
            last_turn: 0,
            unread: false,
            unloaded: true,
            unloaded_at: Some(now),
            dormant_pane_synced: false,
            pending_close_panes: Vec::new(),
            snapshot: Some(snapshot.clone()),
        });

        rec.snapshot = Some(snapshot);
        rec.unloaded = true;
        rec.unloaded_at = Some(now);
        rec.dormant_pane_synced = false;
        rec.updated_at = now;

        if let Ok(ev) = store.upsert_thread(&rec) {
            let _ = events.send(DomainEvent::StatePatch {
                core_id: core_id.to_string(),
                machine: None,
                seq: ev.seq,
                kind: ev.kind,
                entity_id: ev.entity_id,
                payload: ev.payload,
            });
        }

        for p in term_panes {
            if let Some(ref tid) = p.terminal {
                let _ = core_client.kill_terminal(tid).await;
                let _ = core_client.rm_terminal(tid).await;
            }
        }
        true
    }
    .instrument(span)
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
