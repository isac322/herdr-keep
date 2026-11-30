use crate::config::home_dir;
use crate::core_client::{CoreClient, CorePane, CoreSnapshot, CoreSpace, CoreTab, CoreTerminal};
use crate::protocol::domain::{
    DomainEvent, PendingClosePane, ProjectRecord, ThreadRecord, ThreadSnapshot,
};
use crate::protocol::EventBus;
use crate::store::{now_ms, Store};
use crate::workers::fs_api::detect_project_favicon;
use crate::workers::git_pr::GitPrWorker;
use crate::workers::scheduler::DeadlineEvalCtx;
use crate::workers::sessions::{
    canonical_path, clean_display_path, clean_harness_title, detect_agent_from_argv,
    detect_agent_kind, discover_session_filtered, expand_tilde, is_auto_placeholder_title,
    read_agy_conversation_meta_filtered, read_session_jsonl_title, SessionDiscoveryFilter,
};
use futures_util::future::join_all;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::Path;
use tracing::Instrument;

#[derive(Default)]
pub struct ReconcileState {
    pub last_git_sweep_at: i64,
    pub tab_enrich_checked_at: HashMap<String, (i64, String)>,
    pub agy_meta_cache: HashMap<(String, String, String), (i64, String)>,
    pub session_probe_cache: HashMap<(String, String, String), (i64, String)>,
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
}

fn oklch_to_hex(l_val: f64, c_val: f64, h_deg: f64) -> String {
    let rad = h_deg.to_radians();
    let a = c_val * rad.cos();
    let b = c_val * rad.sin();
    let l_ = l_val + 0.3963377774 * a + 0.2158037573 * b;
    let m_ = l_val - 0.1055613458 * a - 0.0638541728 * b;
    let s_ = l_val - 0.0894841775 * a - 1.291485548 * b;
    let l = l_ * l_ * l_;
    let m = m_ * m_ * m_;
    let s = s_ * s_ * s_;
    let lr = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
    let lg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
    let lb = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
    let to_srgb = |x: f64| -> u8 {
        let cl = x.clamp(0.0, 1.0);
        let sr = if cl <= 0.0031308 {
            12.92 * cl
        } else {
            1.055 * cl.powf(1.0 / 2.4) - 0.055
        };
        (sr * 255.0).round().clamp(0.0, 255.0) as u8
    };
    format!("#{:02x}{:02x}{:02x}", to_srgb(lr), to_srgb(lg), to_srgb(lb))
}

fn fnv1a_hash_str(s: &str) -> usize {
    let mut h: u32 = 2_166_136_261;
    for cu in s.encode_utf16() {
        h ^= cu as u32;
        h = h.wrapping_mul(16_777_619);
    }
    h as usize
}

fn hex_approx_hue(hex: &str) -> Option<f64> {
    let clean = hex.trim().strip_prefix('#').unwrap_or(hex.trim());
    if clean.len() != 6 {
        return None;
    }
    let n = u32::from_str_radix(clean, 16).ok()?;
    let r = ((n >> 16) & 255) as f64 / 255.0;
    let g = ((n >> 8) & 255) as f64 / 255.0;
    let b = (n & 255) as f64 / 255.0;
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let d = max - min;
    if d == 0.0 {
        return Some(0.0);
    }
    let mut h = if (max - r).abs() < f64::EPSILON {
        ((g - b) / d) % 6.0
    } else if (max - g).abs() < f64::EPSILON {
        (b - r) / d + 2.0
    } else {
        (r - g) / d + 4.0
    };
    h *= 60.0;
    if h < 0.0 {
        h += 360.0;
    }
    Some(h)
}

pub fn pick_distinct_color(existing: &[String], seed: &str) -> String {
    let ring1: Vec<(String, f64)> = (0..16)
        .map(|i| {
            let hue = (20.0 + (i as f64) * 22.5) % 360.0;
            (oklch_to_hex(0.5, 0.14, hue), hue)
        })
        .collect();
    let ring2: Vec<(String, f64)> = (0..16)
        .map(|i| {
            let hue = (20.0 + (i as f64) * 22.5 + 11.25) % 360.0;
            (oklch_to_hex(0.41, 0.13, hue), hue)
        })
        .collect();
    let mut all = Vec::with_capacity(32);
    all.extend(ring1.iter().cloned());
    all.extend(ring2.iter().cloned());

    let used_list: Vec<String> = existing
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    let used_set: HashSet<&str> = used_list.iter().map(String::as_str).collect();
    let hue_by_hex: HashMap<&str, f64> = all.iter().map(|(hx, hue)| (hx.as_str(), *hue)).collect();
    let used_hues: Vec<f64> = used_list
        .iter()
        .filter_map(|hx| {
            hue_by_hex
                .get(hx.as_str())
                .copied()
                .or_else(|| hex_approx_hue(hx))
        })
        .collect();

    let pick_best = |candidates: &[&(String, f64)]| -> String {
        if used_hues.is_empty() {
            return candidates[fnv1a_hash_str(seed) % candidates.len()]
                .0
                .clone();
        }
        let mut best_score = -1.0_f64;
        let mut best: Vec<&(String, f64)> = Vec::new();
        for cand in candidates {
            let mut min_dist = 360.0_f64;
            for &uh in &used_hues {
                let diff = (cand.1 - uh).abs();
                let ang = diff.min(360.0 - diff);
                if ang < min_dist {
                    min_dist = ang;
                }
            }
            if min_dist > best_score + 1e-6 {
                best_score = min_dist;
                best.clear();
                best.push(*cand);
            } else if (min_dist - best_score).abs() <= 1e-6 {
                best.push(*cand);
            }
        }
        best[fnv1a_hash_str(seed) % best.len()].0.clone()
    };

    let ring1_unused: Vec<&(String, f64)> = ring1
        .iter()
        .filter(|(hx, _)| !used_set.contains(hx.as_str()))
        .collect();
    if !ring1_unused.is_empty() {
        return pick_best(&ring1_unused);
    }
    let ring2_unused: Vec<&(String, f64)> = ring2
        .iter()
        .filter(|(hx, _)| !used_set.contains(hx.as_str()))
        .collect();
    if !ring2_unused.is_empty() {
        return pick_best(&ring2_unused);
    }

    let mut counts: HashMap<&str, usize> = HashMap::new();
    for hx in &used_list {
        *counts.entry(hx.as_str()).or_insert(0) += 1;
    }
    let min_count = all
        .iter()
        .map(|(hx, _)| counts.get(hx.as_str()).copied().unwrap_or(0))
        .min()
        .unwrap_or(0);
    let least_used: Vec<&(String, f64)> = all
        .iter()
        .filter(|(hx, _)| counts.get(hx.as_str()).copied().unwrap_or(0) == min_count)
        .collect();
    least_used[fnv1a_hash_str(seed) % least_used.len()]
        .0
        .clone()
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
    let tr = p.trim().replace('\\', "/");
    if tr.len() > 1 && !(tr.len() == 3 && tr.ends_with(":/")) {
        tr.trim_end_matches('/').to_string()
    } else {
        tr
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
            if term
                .map(|t| t.status_kind.trim().eq_ignore_ascii_case("question"))
                .unwrap_or(false)
            {
                "awaiting_input".into()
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

pub fn detect_terminal_agent_kind(term: &CoreTerminal, pane: Option<&CorePane>) -> String {
    let mut saw_shell = false;
    let argv_agent = detect_agent_from_argv(&term.argv);
    let cands: [Option<&str>; 8] = [
        term.labels.get("keep.agent").map(String::as_str),
        term.labels.get("t3.agent").map(String::as_str),
        Some(term.app.as_str()),
        Some(term.agent.as_str()),
        (!argv_agent.is_empty()).then_some(argv_agent.as_str()),
        Some(term.program.as_str()),
        pane.map(|p| p.app.as_str()),
        pane.map(|p| p.program.as_str()),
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
    (best, max_turn, best_agent, working_since)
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

fn insert_claimed_file(set: &mut BTreeSet<String>, raw: &str) {
    let tr = raw.trim();
    if tr.is_empty() {
        return;
    }
    set.insert(tr.to_string());
    let p = Path::new(tr);
    set.insert(clean_display_path(p));
    set.insert(clean_display_path(&canonical_path(p)));
    let exp = expand_tilde(tr);
    set.insert(clean_display_path(&exp));
    set.insert(clean_display_path(&canonical_path(&exp)));
}

fn collect_claimed_sessions(
    snap: &CoreSnapshot,
    threads: &BTreeMap<String, ThreadRecord>,
) -> HashMap<String, (BTreeSet<String>, BTreeSet<String>)> {
    let mut claimed: HashMap<String, (BTreeSet<String>, BTreeSet<String>)> = HashMap::new();
    for (tab_id, rec) in threads {
        if let Some(ref th_snap) = rec.snapshot {
            let entry = claimed.entry(tab_id.clone()).or_default();
            let sid = th_snap.session_id.trim();
            if !sid.is_empty() {
                entry.0.insert(sid.to_string());
            }
            insert_claimed_file(&mut entry.1, &th_snap.session_file);
        }
    }
    for p in &snap.panes {
        if let Some(term) = p.terminal.as_ref().and_then(|a| snap.terminals.get(a)) {
            let entry = claimed.entry(p.tab.clone()).or_default();
            for key in ["keep.session_id", "t3.session_id"] {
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
        if matches!(
            p.mod_name.as_deref(),
            Some("keep-dormant") | Some("t3-dormant")
        ) {
            if let Some(snap_obj) = p
                .props
                .as_ref()
                .and_then(|pr| pr.get("snapshot"))
                .and_then(|v| v.as_object())
            {
                let entry = claimed.entry(p.tab.clone()).or_default();
                if let Some(sid) = snap_obj.get("sessionId").and_then(|v| v.as_str()) {
                    let tr = sid.trim();
                    if !tr.is_empty() {
                        entry.0.insert(tr.to_string());
                    }
                }
                if let Some(sf) = snap_obj.get("sessionFile").and_then(|v| v.as_str()) {
                    insert_claimed_file(&mut entry.1, sf);
                }
            }
        }
    }
    claimed
}

fn build_discovery_filter_for_tab(
    tab_id: &str,
    min_modified_ms: Option<i64>,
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
        exclude_session_ids,
        exclude_session_files,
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
    let exp = expand_tilde(tr);
    filter
        .exclude_session_files
        .contains(&clean_display_path(&exp))
        || filter
            .exclude_session_files
            .contains(&clean_display_path(&canonical_path(&exp)))
}

fn resolve_lead_agent_info<'a, 'b>(
    tab_panes: &[&'a CorePane],
    terminals: &'a BTreeMap<String, CoreTerminal>,
    best_agent: Option<&'b str>,
    snapshot: Option<&ThreadSnapshot>,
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
    let sid = lead_term
        .and_then(|t| {
            t.labels
                .get("keep.session_id")
                .or_else(|| t.labels.get("t3.session_id"))
        })
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| snapshot.map(|s| s.session_id.trim().to_string()))
        .unwrap_or_default();
    let sfile = lead_term
        .and_then(|t| {
            t.labels
                .get("keep.session_file")
                .or_else(|| t.labels.get("t3.session_file"))
        })
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or_else(|| snapshot.map(|s| s.session_file.trim().to_string()))
        .unwrap_or_default();
    Some((ag_kind, lead_term, sid, sfile))
}

#[allow(clippy::too_many_arguments)]
fn maybe_enqueue_title_probe(
    tab_id: &str,
    tab_panes: &[&CorePane],
    terminals: &BTreeMap<String, CoreTerminal>,
    sp_folder: &str,
    snapshot: Option<&ThreadSnapshot>,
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
    if title_source == "manual" {
        return;
    }
    let Some((ag_kind, lead_term, sid, sfile)) =
        resolve_lead_agent_info(tab_panes, terminals, best_agent, snapshot)
    else {
        return;
    };
    if ag_kind != "agy" && !live_pane_title.is_empty() {
        return;
    }

    // Skip cwd fallback on brand-new untouched sessions so they never steal another tab's title.
    if sid.is_empty() && sfile.is_empty() && max_turn == 0 && status == "idle" {
        return;
    }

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

    let (last_checked, prev_sid) = state
        .tab_enrich_checked_at
        .get(tab_id)
        .map(|(ts, s)| (*ts, s.as_str()))
        .unwrap_or((jsonl_title_checked_at, ""));
    let sid_changed = !sid.is_empty() && sid != prev_sid;
    if !sid_changed && last_checked > 0 && now - last_checked < 15_000 {
        return;
    }

    let discovery_filter = if sid.is_empty() && sfile.is_empty() {
        let min_modified_ms = lead_term
            .and_then(|t| t.created_ms)
            .unwrap_or(rec_created_at);
        Some(build_discovery_filter_for_tab(
            tab_id,
            Some(min_modified_ms),
            claimed_by_tab,
        ))
    } else {
        None
    };

    let key = if ag_kind == "agy" {
        Some(TitleProbeKey::Agy {
            cwd: tab_cwd,
            sid: sid.clone(),
            space_folder: sp_folder.to_string(),
            filter: if sid.is_empty() {
                discovery_filter
            } else {
                None
            },
        })
    } else if !sfile.is_empty() {
        Some(TitleProbeKey::JsonlFile {
            ag_kind: ag_kind.to_string(),
            file: sfile,
            cwd: tab_cwd,
            space_folder: sp_folder.to_string(),
        })
    } else if !tab_cwd.is_empty() {
        let filter = discovery_filter.unwrap_or_else(|| {
            let min_modified_ms = lead_term
                .and_then(|t| t.created_ms)
                .unwrap_or(rec_created_at);
            build_discovery_filter_for_tab(tab_id, Some(min_modified_ms), claimed_by_tab)
        });
        let cache_key = (tab_id.to_string(), ag_kind.to_string(), tab_cwd.clone());
        let cached = state.session_probe_cache.get(&cache_key);
        let cache_fresh = cached.is_some_and(|(ts, _)| *ts > 0 && now - *ts < 30_000);
        let db_fresh =
            session_discovery_checked_at > 0 && now - session_discovery_checked_at < 30_000;
        if let Some((_, cached_file)) = cached.filter(|_| cache_fresh) {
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
        } else if cached.is_none() && db_fresh {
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

    state
        .tab_enrich_checked_at
        .insert(tab_id.to_string(), (now, sid));
    if let Some(k) = key {
        pending_enrich.push(PendingEnrichTask {
            tab_id: tab_id.to_string(),
            key: k,
            ag_kind: ag_kind.to_string(),
            clear_stale_on_empty: sid_changed,
        });
    }
}

fn parse_dormant_pane_snapshot(
    tab_id: &str,
    props: Option<&Value>,
    sp_folder: &str,
    fallback_title: &str,
    now: i64,
) -> Option<ThreadSnapshot> {
    let snap_obj = props?.get("snapshot")?.as_object()?;
    let get_s = |k: &str| {
        snap_obj
            .get(k)
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .unwrap_or_default()
    };
    let preview_lines = snap_obj
        .get("previewLines")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(str::to_string))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let agent = {
        let a = get_s("agent");
        if a.is_empty() {
            "shell".into()
        } else {
            a
        }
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
    Some(ThreadSnapshot {
        tab_id: tab_id.to_string(),
        agent,
        machine: None,
        session_id: get_s("sessionId"),
        session_file: get_s("sessionFile"),
        session_file_exists: snap_obj
            .get("sessionFileExists")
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
    })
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
        let deleted_tabs = store.list_deleted_tabs().unwrap_or_default();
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
        let claimed_by_tab = collect_claimed_sessions(&snap, &cur_threads);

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
                        let norm_clone = norm_sp_folder.clone();
                        let app_home_clone = app_home.to_path_buf();
                        let favicon_path = tokio::task::spawn_blocking(move || {
                            detect_project_favicon(&norm_clone, &app_home_clone)
                        })
                        .await
                        .unwrap_or_default();
                        let rec = ProjectRecord {
                            key: pkey.clone(),
                            folder: norm_sp_folder.clone(),
                            machine: None,
                            name,
                            custom_name: false,
                            color: Some(pick_distinct_color(&existing_colors, &norm_sp_folder)),
                            custom_color: false,
                            favicon_path,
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
                active_tab_ids.insert(tab.id.clone());
                if !cur_threads.contains_key(&tab.id) && deleted_tabs.contains(&tab.id) {
                    continue;
                }
                total_tabs += 1;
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
                let live_pane_title =
                    extract_live_pane_title(tab_panes, &snap.terminals, &sp.folder);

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

                    let pending_term_ids: HashSet<&str> = next
                        .pending_close_panes
                        .iter()
                        .filter_map(|p| p.terminal.as_deref())
                        .collect();
                    // Clear dormant flag only when an actual live terminal in snap.terminals re-attaches
                    let has_live_term = tab_panes.iter().any(|p| {
                        p.terminal
                            .as_deref()
                            .filter(|addr| !pending_term_ids.contains(*addr))
                            .and_then(|addr| snap.terminals.get(addr))
                            .is_some_and(|t| t.term_state != "finished")
                    });
                    let dormant_pane = tab_panes.iter().find(|p| {
                        matches!(
                            p.mod_name.as_deref(),
                            Some("keep-dormant") | Some("t3-dormant")
                        )
                    });
                    let has_keep_dormant = tab_panes
                        .iter()
                        .any(|p| p.mod_name.as_deref() == Some("keep-dormant"));
                    let has_legacy_dormant = tab_panes
                        .iter()
                        .any(|p| p.mod_name.as_deref() == Some("t3-dormant"));

                    if next.title_source != "manual" {
                        // Self-heal polluted auto rows on brand-new untouched live agent tabs.
                        if !next.unloaded
                            && dormant_pane.is_none()
                            && has_live_term
                            && !next.jsonl_title.is_empty()
                            && max_turn == 0
                            && status == "idle"
                        {
                            if let Some((_, lead_term, sid, sfile)) = resolve_lead_agent_info(
                                tab_panes,
                                &snap.terminals,
                                best_agent.as_deref(),
                                next.snapshot.as_ref(),
                            ) {
                                if lead_term.is_some_and(|t| t.term_state != "finished")
                                    && sid.is_empty()
                                    && sfile.is_empty()
                                {
                                    next.jsonl_title.clear();
                                    dirty = true;
                                }
                            }
                        }

                        let is_agy = best_agent.as_deref() == Some("agy")
                            || next.snapshot.as_ref().is_some_and(|s| s.agent == "agy");
                        let snap_title = if next.unloaded {
                            next.snapshot
                                .as_ref()
                                .map(|s| s.title.trim())
                                .filter(|s| !s.is_empty() && !is_auto_tab_placeholder(s, &sp.name))
                        } else {
                            None
                        };
                        let fallback = if let Some(st) = snap_title {
                            st.to_string()
                        } else if !cur_tab_name.is_empty() {
                            cur_tab_name.clone()
                        } else if !sp.name.is_empty() && sp.name != "No project" {
                            sp.name.clone()
                        } else {
                            format!("Thread {}", tab.index)
                        };
                        let desired = if is_agy {
                            if !next.jsonl_title.is_empty() {
                                next.jsonl_title.clone()
                            } else if !live_pane_title.is_empty() {
                                live_pane_title.clone()
                            } else {
                                fallback
                            }
                        } else if !live_pane_title.is_empty() {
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
                    let is_active_signal = matches!(
                        status.as_str(),
                        "working" | "pending_approval" | "awaiting_input"
                    );
                    let settled_same_run = next.settled_while_working
                        && is_active_signal
                        && next.last_status == status
                        && !next
                            .settled_at
                            .is_some_and(|sa| work_since.is_some_and(|ws| ws > sa));
                    if next.settled && !settled_same_run && is_active_signal {
                        next.settled = false;
                        next.settled_at = None;
                        next.settled_reason = None;
                        next.settled_while_working = false;
                        dirty = true;
                    }
                    if next.snoozed_until.is_some()
                        && !next.woke_from_snooze
                        && (is_active_signal || status == "failed")
                    {
                        next.snoozed_until = None;
                        next.snoozed_at = None;
                        next.woke_from_snooze = true;
                        dirty = true;
                    }

                    if status == "working" {
                        if next.last_status != "working" {
                            next.working_since = Some(work_since.unwrap_or(now));
                            next.settled_while_working = false;
                            next.last_status = "working".into();
                            dirty = true;
                        } else if next.working_since.is_none() {
                            next.working_since = Some(work_since.unwrap_or(now));
                            dirty = true;
                        } else if let Some(ws) = work_since {
                            if next.working_since.is_some_and(|cur| ws > cur) {
                                next.working_since = Some(ws);
                                dirty = true;
                            }
                        }
                        if next.working_left_at.is_some() {
                            next.working_left_at = None;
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
                            next.settled_while_working = false;
                            next.last_activity_at = now;
                            finished_tabs.push((tab.id.clone(), sp.folder.clone()));
                            if !tab.active && !next.settled {
                                next.unread = true;
                            }
                            dirty = true;
                        }
                    } else if next.last_status != status {
                        next.last_status = status.clone();
                        if !is_active_signal && next.settled_while_working {
                            next.settled_while_working = false;
                        }
                        next.last_activity_at = now;
                        dirty = true;
                    }

                    if max_turn > next.last_turn {
                        next.last_turn = max_turn;
                        next.last_activity_at = now;
                        if tab.active || next.settled {
                            next.seen_turn = max_turn;
                            if next.settled && next.unread {
                                next.unread = false;
                            }
                        } else {
                            next.unread = true;
                        }
                        dirty = true;
                    }
                    if (tab.active || next.settled) && next.unread {
                        next.unread = false;
                        next.seen_turn = next.last_turn;
                        dirty = true;
                    }

                    if has_live_term && next.unloaded {
                        next.unloaded = false;
                        next.dormant_pane_synced = true;
                        next.pending_close_panes.clear();
                        dirty = true;
                    } else if !has_live_term {
                        if let Some(dp) = dormant_pane {
                            if !next.unloaded {
                                next.unloaded = true;
                                if next.unloaded_at.is_none() {
                                    next.unloaded_at = Some(now);
                                }
                                dirty = true;
                            }
                            if next.snapshot.is_none() {
                                if let Some(recovered) = parse_dormant_pane_snapshot(
                                    &tab.id,
                                    dp.props.as_ref(),
                                    &sp.folder,
                                    &next.title,
                                    now,
                                ) {
                                    next.snapshot = Some(recovered);
                                    dirty = true;
                                }
                            }
                            if has_legacy_dormant && !has_keep_dormant && next.dormant_pane_synced {
                                next.dormant_pane_synced = false;
                                dirty = true;
                            } else if has_keep_dormant
                                && !has_legacy_dormant
                                && tab_panes.iter().all(|p| p.terminal.is_none())
                                && !next.dormant_pane_synced
                                && next.pending_close_panes.is_empty()
                            {
                                next.dormant_pane_synced = true;
                                dirty = true;
                            }
                        }
                    }

                    // Enqueue lazy JSONL / AGY title enrichment (throttled in memory, skipping shells)
                    maybe_enqueue_title_probe(
                        &tab.id,
                        tab_panes,
                        &snap.terminals,
                        &sp.folder,
                        next.snapshot.as_ref(),
                        &next.title_source,
                        &live_pane_title,
                        best_agent.as_deref(),
                        &status,
                        max_turn,
                        next.created_at,
                        &claimed_by_tab,
                        next.jsonl_title_checked_at,
                        next.session_discovery_checked_at,
                        now,
                        state,
                        &mut pending_enrich,
                    );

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
                        live_pane_title.clone()
                    } else if !cur_tab_name.is_empty() {
                        cur_tab_name.clone()
                    } else if !sp.name.is_empty() && sp.name != "No project" {
                        sp.name.clone()
                    } else {
                        format!("Thread {}", tab.index)
                    };

                    let has_live_term = tab_panes.iter().any(|p| {
                        p.terminal
                            .as_deref()
                            .and_then(|addr| snap.terminals.get(addr))
                            .is_some_and(|t| t.term_state != "finished")
                    });
                    let dormant_pane = tab_panes.iter().find(|p| {
                        matches!(
                            p.mod_name.as_deref(),
                            Some("keep-dormant") | Some("t3-dormant")
                        )
                    });
                    let has_keep_dormant = tab_panes
                        .iter()
                        .any(|p| p.mod_name.as_deref() == Some("keep-dormant"));
                    let has_legacy_dormant = tab_panes
                        .iter()
                        .any(|p| p.mod_name.as_deref() == Some("t3-dormant"));
                    let init_unloaded = !has_live_term && dormant_pane.is_some();
                    let init_snapshot = dormant_pane.filter(|_| init_unloaded).and_then(|dp| {
                        parse_dormant_pane_snapshot(
                            &tab.id,
                            dp.props.as_ref(),
                            &sp.folder,
                            &init_title,
                            now,
                        )
                    });
                    let init_dormant_synced =
                        !(init_unloaded && has_legacy_dormant && !has_keep_dormant);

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
                        seen_turn: if tab.active || tab.settled {
                            max_turn
                        } else {
                            0
                        },
                        last_turn: max_turn,
                        unread: false,
                        unloaded: init_unloaded,
                        unloaded_at: init_unloaded.then_some(now),
                        dormant_pane_synced: init_dormant_synced,
                        pending_close_panes: vec![],
                        snapshot: init_snapshot,
                    };
                    if let Ok(ev) = store.upsert_thread(&rec) {
                        threads_written += 1;
                        let title_source = rec.title_source.clone();
                        let rec_created_at = rec.created_at;
                        cur_threads.insert(rec.id.clone(), rec);
                        let _ = events.send(DomainEvent::StatePatch {
                            core_id: core_id.to_string(),
                            machine: None,
                            seq: ev.seq,
                            kind: ev.kind,
                            entity_id: ev.entity_id,
                            payload: ev.payload,
                        });
                        maybe_enqueue_title_probe(
                            &tab.id,
                            tab_panes,
                            &snap.terminals,
                            &sp.folder,
                            None,
                            &title_source,
                            &live_pane_title,
                            best_agent.as_deref(),
                            &status,
                            max_turn,
                            rec_created_at,
                            &claimed_by_tab,
                            0,
                            0,
                            now,
                            state,
                            &mut pending_enrich,
                        );
                    }
                }
            }
        }

        if snap.connected && !deleted_tabs.is_empty() {
            let _ = store.prune_deleted_tabs(&active_tab_ids);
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
            .retain(|(tid, _, _), (ts, _)| active_tab_ids.contains(tid) && now - *ts < 300_000);

        // Execute deduplicated blocking title probes off Tokio worker threads
        let mut did_enrich_io = false;
        if !pending_enrich.is_empty() {
            let mut uniq_probes: BTreeSet<TitleProbeKey> = BTreeSet::new();
            let mut probe_results: HashMap<TitleProbeKey, String> = HashMap::new();
            for task in &pending_enrich {
                if let TitleProbeKey::Agy {
                    cwd,
                    sid,
                    space_folder,
                    filter: None,
                } = &task.key
                {
                    if !sid.is_empty() {
                        if let Some((ts, title)) = state.agy_meta_cache.get(&(
                            cwd.clone(),
                            sid.clone(),
                            space_folder.clone(),
                        )) {
                            let ttl = if title.is_empty() { 1_500 } else { 15_000 };
                            if now - *ts < ttl {
                                probe_results.insert(task.key.clone(), title.clone());
                                continue;
                            }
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
                            filter,
                        } => {
                            let enrich_span = tracing::info_span!(
                                "worker.reconciler.title_enrich",
                                agent = "agy",
                                found_title = tracing::field::Empty
                            );
                            let _g = enrich_span.enter();
                            let clean =
                                read_agy_conversation_meta_filtered(&cwd, &sid, filter.as_ref())
                                    .map(|meta| {
                                        clean_harness_title(&meta.title, &cwd, &space_folder)
                                    })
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
                            let eff_file = discover_session_filtered(&ag_kind, &cwd, Some(&filter))
                                .session_file;
                            let clean = if !eff_file.is_empty() {
                                let raw_title = read_session_jsonl_title(&ag_kind, &eff_file);
                                clean_harness_title(&raw_title, &cwd, &space_folder)
                            } else {
                                String::new()
                            };
                            enrich_span.record("found_title", !clean.is_empty());
                            (k_out, clean, Some((tab_id, ag_kind, cwd, eff_file)))
                        }
                    })
                });

                for (key, clean, disc_opt) in join_all(probe_futs).await.into_iter().flatten() {
                    if let TitleProbeKey::Agy {
                        ref cwd,
                        ref sid,
                        ref space_folder,
                        filter: None,
                    } = key
                    {
                        if !sid.is_empty() {
                            state.agy_meta_cache.insert(
                                (cwd.clone(), sid.clone(), space_folder.clone()),
                                (now, clean.clone()),
                            );
                        }
                    }
                    if let Some((tid, ag, dcwd, sfile)) = disc_opt {
                        state
                            .session_probe_cache
                            .insert((tid, ag, dcwd), (now, sfile));
                    }
                    probe_results.insert(key, clean);
                }
            }

            let has_updates = pending_enrich.iter().any(|t| {
                probe_results
                    .get(&t.key)
                    .is_some_and(|s| !s.is_empty() || t.clear_stale_on_empty)
            });
            if has_updates {
                let fresh_snap = core_client.snapshot().await;
                let mut fresh_panes_by_tab: HashMap<&str, Vec<&CorePane>> = HashMap::new();
                for p in &fresh_snap.panes {
                    fresh_panes_by_tab
                        .entry(p.tab.as_str())
                        .or_default()
                        .push(p);
                }

                for task in pending_enrich {
                    let Some(clean) = probe_results.get(&task.key) else {
                        continue;
                    };
                    let Ok(Some(mut fresh_rec)) = store.get_thread(&task.tab_id) else {
                        continue;
                    };
                    if fresh_rec.title_source == "manual" {
                        continue;
                    }
                    let sp_info = fresh_snap
                        .spaces
                        .iter()
                        .find(|s| s.id == fresh_rec.space_id);
                    let sp_folder = sp_info.map(|s| s.folder.as_str()).unwrap_or("");
                    let sp_name = sp_info.map(|s| s.name.as_str()).unwrap_or("");
                    let fresh_tab =
                        sp_info.and_then(|s| s.tabs.iter().find(|t| t.id == fresh_rec.id));
                    let cur_tab_name = fresh_tab
                        .filter(|t| t.named)
                        .map(|t| t.name.trim())
                        .unwrap_or("");
                    let live_now = fresh_panes_by_tab
                        .get(task.tab_id.as_str())
                        .map(|tpanes| {
                            extract_live_pane_title(tpanes, &fresh_snap.terminals, sp_folder)
                        })
                        .unwrap_or_default();

                    if clean.is_empty() {
                        if task.clear_stale_on_empty && !fresh_rec.jsonl_title.is_empty() {
                            fresh_rec.jsonl_title.clear();
                            fresh_rec.title = if !live_now.is_empty() {
                                live_now
                            } else if !cur_tab_name.is_empty() {
                                cur_tab_name.to_string()
                            } else if !sp_name.is_empty() && sp_name != "No project" {
                                sp_name.to_string()
                            } else if let Some(t) = fresh_tab {
                                format!("Thread {}", t.index)
                            } else {
                                "Thread".to_string()
                            };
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
                        continue;
                    }

                    if !live_now.is_empty() && task.ag_kind != "agy" {
                        continue;
                    }
                    if fresh_rec.title != *clean || fresh_rec.jsonl_title != *clean {
                        fresh_rec.jsonl_title = clean.clone();
                        fresh_rec.title = clean.clone();
                        fresh_rec.jsonl_title_checked_at = now;
                        if matches!(task.key, TitleProbeKey::DiscoverAndJsonl { .. }) {
                            fresh_rec.session_discovery_checked_at = now;
                        }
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
                let mut pr_pairs: BTreeMap<(String, String), Option<String>> = BTreeMap::new();
                for entry in fg_results.into_iter().flatten() {
                    let (gi, changed) = entry;
                    if changed {
                        total_gc += 1;
                    }
                    if gi.is_git {
                        if let Some(ref br) = gi.branch {
                            if !br.is_empty() && br != "main" && br != "master" {
                                pr_pairs.insert((gi.root, br.clone()), gi.common_dir);
                            }
                        }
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
    let plugin_dir_path = app_home.join("agent-hooks/claude-plugin");
    let has_plugin_dir = plugin_dir_path.is_dir();
    let plugin_dir = clean_display_path(&plugin_dir_path);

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
            let mut v = vec!["claude".into()];
            if has_plugin_dir {
                v.push("--plugin-dir".into());
                v.push(plugin_dir);
            }
            if !sid.is_empty() {
                v.push("--resume".into());
                v.push(sid.into());
            }
            agent_argv = Some(v);
        }
        "codex" => {
            let mut v = vec!["codex".into(), "--no-daemon".into()];
            if !sid.is_empty() {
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
        let top_argv = read_argv_arr(hc_detail.as_ref().and_then(|d| d.get("argv")));
        let term_detect = lead_term
            .map(|t| detect_terminal_agent_kind(t, Some(lead_pane)))
            .unwrap_or_default();
        let hc_cands = [
            labels.get("keep.agent").map(String::as_str).unwrap_or(""),
            labels.get("t3.agent").map(String::as_str).unwrap_or(""),
            hc_detail
                .as_ref()
                .and_then(|d| d.pointer("/status/app"))
                .and_then(|v| v.as_str())
                .unwrap_or(""),
            hc_detail
                .as_ref()
                .and_then(|d| d.pointer("/foreground/name"))
                .and_then(|v| v.as_str())
                .unwrap_or(""),
            lead_pane.app.as_str(),
            lead_pane.program.as_str(),
            hc_detail
                .as_ref()
                .and_then(|d| d.get("agent"))
                .and_then(|v| v.as_str())
                .unwrap_or(""),
        ];
        let mut agent_kind = if !term_detect.is_empty() && term_detect != "shell" {
            term_detect
        } else {
            let fg_arg_kind = detect_agent_from_argv(&fg_argv);
            let top_arg_kind = detect_agent_from_argv(&top_argv);
            hc_cands
                .iter()
                .map(|raw| detect_agent_kind(raw))
                .chain(std::iter::once(fg_arg_kind))
                .chain(std::iter::once(top_arg_kind))
                .find(|k| !k.is_empty() && k != "shell")
                .unwrap_or_else(|| "shell".to_string())
        };

        let mut session_id = labels
            .get("keep.session_id")
            .or_else(|| labels.get("t3.session_id"))
            .cloned()
            .unwrap_or_default();
        let mut session_file = labels
            .get("keep.session_file")
            .or_else(|| labels.get("t3.session_file"))
            .cloned()
            .unwrap_or_default();
        let sf_clone = session_file.clone();
        let mut session_file_exists = if sf_clone.is_empty() {
            false
        } else {
            tokio::task::spawn_blocking(move || expand_tilde(&sf_clone).is_file())
                .await
                .unwrap_or(false)
        };

        let existing = store.get_thread(tab_id).ok().flatten();
        let mut discovered_title = String::new();
        let term_turn = lead_term.map(|t| t.turn).or_else(|| {
            hc_detail
                .as_ref()
                .and_then(|d| d.get("turn"))
                .and_then(|v| v.as_i64())
        });
        let skip_untouched_fallback = session_id.is_empty()
            && session_file.is_empty()
            && term_turn == Some(0)
            && normalize_pane_status(Some(lead_pane), lead_term) == "idle";
        if !skip_untouched_fallback
            && (session_id.is_empty() || (!session_file_exists && agent_kind != "agy"))
            && agent_kind != "shell"
        {
            let all_threads = store.list_threads().unwrap_or_default();
            let claimed_by_tab = collect_claimed_sessions(&snap, &all_threads);
            let min_modified_ms = lead_term
                .and_then(|t| t.created_ms)
                .or_else(|| {
                    hc_detail
                        .as_ref()
                        .and_then(|d| d.get("created_ms"))
                        .and_then(|v| v.as_i64())
                })
                .or_else(|| existing.as_ref().map(|m| m.created_at));
            let filter = build_discovery_filter_for_tab(tab_id, min_modified_ms, &claimed_by_tab);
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
                    !disc.session_file.is_empty() && expand_tilde(&disc.session_file).is_file();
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
            .or_else(|| (!discovered_title.is_empty()).then_some(discovered_title))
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

        let pending_close_panes: Vec<PendingClosePane> = term_panes
            .iter()
            .map(|p| PendingClosePane {
                pane: p.pane.clone(),
                terminal: p.terminal.clone(),
            })
            .collect();

        // Phase 1: end live child processes BEFORE emitting unloaded=true so reconciler never
        // observes an un-pending live terminal, while leaving the finished terminal anchor
        // alive until the GUI splits in `keep-dormant` and acks via `thread.ack_dormant_pane`.
        for p in &term_panes {
            if let Some(ref tid) = p.terminal {
                let already_finished = snap
                    .terminals
                    .get(tid)
                    .is_some_and(|t| t.term_state == "finished");
                if !already_finished {
                    let _ = core_client.kill_terminal(tid).await;
                }
            }
        }

        rec.snapshot = Some(snapshot);
        rec.unloaded = true;
        rec.unloaded_at = Some(now);
        rec.dormant_pane_synced = false;
        rec.pending_close_panes = pending_close_panes;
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
        let (_, _, ag1, _) = pick_highest_status(&[&p1], &terms1, &tab);
        assert_eq!(ag1.as_deref(), Some("agy"));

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
        let (_, _, ag2, _) = pick_highest_status(&[&p_sh, &p2], &terms2, &tab);
        assert_eq!(ag2.as_deref(), Some("agy"));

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
        let (_, _, ag3, _) = pick_highest_status(&[&p3], &terms3, &tab);
        assert_eq!(ag3.as_deref(), Some("agy"));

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
                        named: true,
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
        let rec_blocked = ThreadRecord {
            id: "tb1".into(),
            space_id: "sp1".into(),
            title: "Blocked Settled".into(),
            title_source: "manual".into(),
            _last_seen_tab_name: "Thread 1".into(),
            jsonl_title: String::new(),
            jsonl_title_checked_at: 0,
            session_discovery_checked_at: 0,
            created_at: now - 10_000,
            updated_at: now - 5_000,
            last_activity_at: now - 5_000,
            last_status: "pending_approval".into(),
            working_since: None,
            working_left_at: None,
            settled: true,
            settled_at: Some(now - 2_000),
            settled_reason: Some("manual".into()),
            settled_while_working: true,
            snoozed_until: None,
            snoozed_at: None,
            woke_from_snooze: false,
            pinned_at: None,
            archived_at: None,
            seen_turn: 3,
            last_turn: 3,
            unread: true, // stale unread flag should also heal
            unloaded: false,
            unloaded_at: None,
            dormant_pane_synced: true,
            pending_close_panes: vec![],
            snapshot: None,
        };
        store.upsert_thread(&rec_blocked).expect("seed tb1");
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
            &mut rstate,
        )
        .await;
        let after_blocked = store.get_thread("tb1").unwrap().unwrap();
        assert!(
            after_blocked.settled,
            "thread settled while pending_approval must stay settled"
        );
        assert!(after_blocked.settled_while_working);
        assert_eq!(after_blocked.last_turn, 5);
        assert_eq!(after_blocked.seen_turn, 5);
        assert!(
            !after_blocked.unread,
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
            &mut rstate,
        )
        .await;
        let after_resumed = store.get_thread("tb1").unwrap().unwrap();
        assert!(
            !after_resumed.settled,
            "transition from settled pending_approval -> working must auto-unsettle"
        );
        assert!(!after_resumed.settled_while_working);
        assert_eq!(after_resumed.last_status, "working");

        // 3. Thread settled while working auto-unsettles when transitioning to pending_approval
        let mut rec_working = after_resumed;
        rec_working.settled = true;
        rec_working.settled_at = Some(now);
        rec_working.settled_reason = Some("manual".into());
        rec_working.settled_while_working = true;
        rec_working.last_status = "working".into();
        store.upsert_thread(&rec_working).expect("seed working tb1");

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
            &mut rstate,
        )
        .await;
        let after_hit_approval = store.get_thread("tb1").unwrap().unwrap();
        assert!(
            !after_hit_approval.settled,
            "transition from settled working -> pending_approval must auto-unsettle"
        );

        // 4. Settled completed thread with advancing turn keeps unread == false
        let mut rec_done = after_hit_approval;
        rec_done.settled = true;
        rec_done.settled_at = Some(now);
        rec_done.settled_reason = Some("manual".into());
        rec_done.settled_while_working = false;
        rec_done.last_status = "completed".into();
        rec_done.unread = false;
        store.upsert_thread(&rec_done).expect("seed done tb1");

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
            &mut rstate,
        )
        .await;
        let after_turn_bump = store.get_thread("tb1").unwrap().unwrap();
        assert!(after_turn_bump.settled);
        assert_eq!(after_turn_bump.last_turn, 9);
        assert_eq!(after_turn_bump.seen_turn, 9);
        assert!(!after_turn_bump.unread);
    }

    #[tokio::test]
    async fn reconcile_tracks_legacy_t3_dormant_and_preserves_unloaded_pending_close() {
        let store = std::sync::Arc::new(Store::open_in_memory().expect("in-memory store"));
        let core_client = CoreClient::new(std::path::PathBuf::from("/nonexistent/core.sock"));
        let events = crate::protocol::EventBus::new(64);
        let git_pr = GitPrWorker::new(
            std::sync::Arc::clone(&store),
            events.clone(),
            std::sync::Arc::new(|| "core-test".to_string()),
        );
        let tmp = tempfile::tempdir().expect("tempdir");
        let now = now_ms();

        let mut terminals = BTreeMap::new();
        terminals.insert(
            "t-pend".into(),
            CoreTerminal {
                address: "t-pend".into(),
                status: "idle".into(),
                term_state: "live".into(),
                ..Default::default()
            },
        );
        terminals.insert(
            "t-fin".into(),
            CoreTerminal {
                address: "t-fin".into(),
                status: "idle".into(),
                term_state: "finished".into(),
                ..Default::default()
            },
        );

        let snap = crate::core_client::CoreSnapshot {
            core_id: Some("core-test".into()),
            connected: true,
            terminals,
            spaces: vec![CoreSpace {
                id: "sp1".into(),
                name: "demo".into(),
                folder: "/tmp/demo".into(),
                tabs: vec![
                    CoreTab {
                        id: "tb-legacy".into(),
                        space_id: "sp1".into(),
                        index: 1,
                        ..Default::default()
                    },
                    CoreTab {
                        id: "tb-pending".into(),
                        space_id: "sp1".into(),
                        index: 2,
                        ..Default::default()
                    },
                    CoreTab {
                        id: "tb-fin".into(),
                        space_id: "sp1".into(),
                        index: 3,
                        ..Default::default()
                    },
                ],
                ..Default::default()
            }],
            panes: vec![
                CorePane {
                    pane: "p-leg".into(),
                    tab: "tb-legacy".into(),
                    space: "sp1".into(),
                    terminal: None,
                    mod_name: Some("t3-dormant".into()),
                    props: Some(serde_json::json!({
                        "tabId": "tb-legacy",
                        "snapshot": {
                            "agent": "omp",
                            "cwd": "/tmp/legacy",
                            "branch": "main",
                            "title": "Legacy Sleep",
                            "previewLines": ["ok"]
                        }
                    })),
                    ..Default::default()
                },
                CorePane {
                    pane: "p-pend".into(),
                    tab: "tb-pending".into(),
                    space: "sp1".into(),
                    terminal: Some("t-pend".into()),
                    ..Default::default()
                },
                CorePane {
                    pane: "p-fin".into(),
                    tab: "tb-fin".into(),
                    space: "sp1".into(),
                    terminal: Some("t-fin".into()),
                    ..Default::default()
                },
            ],
            ..Default::default()
        };
        core_client.set_snapshot_for_test(snap).await;

        let mk_unloaded = |id: &str, pending: Vec<PendingClosePane>| ThreadRecord {
            id: id.into(),
            space_id: "sp1".into(),
            title: id.into(),
            title_source: "manual".into(),
            _last_seen_tab_name: String::new(),
            jsonl_title: String::new(),
            jsonl_title_checked_at: 0,
            session_discovery_checked_at: 0,
            created_at: now - 5_000,
            updated_at: now - 1_000,
            last_activity_at: now - 5_000,
            last_status: "idle".into(),
            working_since: None,
            working_left_at: None,
            settled: true,
            settled_at: Some(now - 5_000),
            settled_reason: Some("manual".into()),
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
            unloaded_at: Some(now - 1_000),
            dormant_pane_synced: false,
            pending_close_panes: pending,
            snapshot: None,
        };
        store
            .upsert_thread(&mk_unloaded(
                "tb-pending",
                vec![PendingClosePane {
                    pane: "p-pend".into(),
                    terminal: Some("t-pend".into()),
                }],
            ))
            .expect("seed tb-pending");
        store
            .upsert_thread(&mk_unloaded("tb-fin", vec![]))
            .expect("seed tb-fin");

        let mut rstate = ReconcileState::default();
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &mut rstate,
        )
        .await;

        let leg = store.get_thread("tb-legacy").unwrap().unwrap();
        assert!(leg.unloaded, "legacy t3-dormant initializes unloaded=true");
        assert!(
            !leg.dormant_pane_synced,
            "legacy t3-dormant queues GUI migration via dormant_pane_synced=false"
        );
        let leg_snap = leg.snapshot.expect("recovered snapshot from t3-dormant");
        assert_eq!(leg_snap.agent, "omp");
        assert_eq!(leg_snap.cwd, "/tmp/legacy");

        let pend = store.get_thread("tb-pending").unwrap().unwrap();
        assert!(
            pend.unloaded,
            "pending_close_panes terminal must not clear unloaded flag"
        );

        let fin = store.get_thread("tb-fin").unwrap().unwrap();
        assert!(
            fin.unloaded,
            "finished terminal anchor must not clear unloaded flag"
        );

        // Clean keep-dormant pane with empty pending_close_panes self-heals dormant_pane_synced=true
        let mut kd_unsynced = mk_unloaded("tb-kd-heal", vec![]);
        kd_unsynced.dormant_pane_synced = false;
        store.upsert_thread(&kd_unsynced).expect("seed tb-kd-heal");
        core_client
            .set_snapshot_for_test(crate::core_client::CoreSnapshot {
                core_id: Some("core-test".into()),
                core_name: None,
                connected: true,
                spaces: vec![CoreSpace {
                    id: "sp1".into(),
                    name: "repo".into(),
                    folder: "/tmp/repo".into(),
                    machine: None,
                    tabs: vec![CoreTab {
                        id: "tb-kd-heal".into(),
                        space_id: "sp1".into(),
                        index: 1,
                        name: "Dormant Heal".into(),
                        named: true,
                        active: false,
                        settled: true,
                        settled_at: Some(now - 5_000),
                        changed_at: Some(now - 5_000),
                        working_since: None,
                    }],
                    ..Default::default()
                }],
                panes: vec![CorePane {
                    pane: "p-kd-heal".into(),
                    tab: "tb-kd-heal".into(),
                    space: "sp1".into(),
                    terminal: None,
                    program: String::new(),
                    cwd: String::new(),
                    branch: None,
                    title: String::new(),
                    status: "idle".into(),
                    mod_name: Some("keep-dormant".into()),
                    props: Some(serde_json::json!({
                        "tabId": "tb-kd-heal",
                        "snapshot": { "agent": "claude", "cwd": "/tmp/repo" }
                    })),
                    ..Default::default()
                }],
                terminals: std::collections::BTreeMap::new(),
                machines: Vec::new(),
            })
            .await;
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &mut rstate,
        )
        .await;
        let healed = store.get_thread("tb-kd-heal").unwrap().unwrap();
        assert!(healed.unloaded);
        assert!(
            healed.dormant_pane_synced,
            "keep-dormant pane without pending closes self-heals dormant_pane_synced"
        );
    }

    #[tokio::test]
    async fn fresh_agy_tab_skips_old_cwd_titles_and_clears_stale_on_sid_attach() {
        use crate::core_client::{CoreSnapshot, CoreSpace, CoreTab};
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

        let store = std::sync::Arc::new(Store::open_in_memory().expect("in-memory store"));
        let events = EventBus::new(64);
        let core_client = CoreClient::new(std::path::PathBuf::from("/nonexistent/core.sock"));
        let git_pr = GitPrWorker::new(
            std::sync::Arc::clone(&store),
            events.clone(),
            std::sync::Arc::new(|| "core-test".to_string()),
        );
        let repo_str = repo_dir.to_string_lossy().to_string();
        let mut rstate = ReconcileState::default();

        let make_snap = |fresh_sid: Option<&str>, fresh_turn: i64, fresh_status: &str| {
            let mut terminals = BTreeMap::new();
            let mut l1 = BTreeMap::new();
            l1.insert("keep.agent".into(), "agy".into());
            l1.insert("keep.session_id".into(), "cid-tab1".into());
            terminals.insert(
                "term-1".into(),
                CoreTerminal {
                    address: "term-1".into(),
                    agent: "agy".into(),
                    status: "idle".into(),
                    term_state: "live".into(),
                    turn: 1,
                    cwd: repo_str.clone(),
                    labels: l1,
                    ..Default::default()
                },
            );
            let mut l2 = BTreeMap::new();
            l2.insert("keep.agent".into(), "agy".into());
            if let Some(s) = fresh_sid {
                l2.insert("keep.session_id".into(), s.to_string());
            }
            terminals.insert(
                "term-2".into(),
                CoreTerminal {
                    address: "term-2".into(),
                    agent: "agy".into(),
                    status: fresh_status.into(),
                    term_state: "live".into(),
                    turn: fresh_turn,
                    cwd: repo_str.clone(),
                    labels: l2,
                    created_ms: Some(1_796_015_000_000),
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
                    folder: repo_str.clone(),
                    tabs: vec![
                        CoreTab {
                            id: "tb-claimed".into(),
                            space_id: "sp1".into(),
                            index: 1,
                            ..Default::default()
                        },
                        CoreTab {
                            id: "tb-fresh".into(),
                            space_id: "sp1".into(),
                            index: 2,
                            ..Default::default()
                        },
                    ],
                    ..Default::default()
                }],
                panes: vec![
                    CorePane {
                        pane: "p1".into(),
                        tab: "tb-claimed".into(),
                        space: "sp1".into(),
                        terminal: Some("term-1".into()),
                        cwd: repo_str.clone(),
                        ..Default::default()
                    },
                    CorePane {
                        pane: "p2".into(),
                        tab: "tb-fresh".into(),
                        space: "sp1".into(),
                        terminal: Some("term-2".into()),
                        cwd: repo_str.clone(),
                        ..Default::default()
                    },
                ],
                ..Default::default()
            }
        };

        // 1. Brand-new untouched agy tab (turn: 0, status: idle, no sid) does not steal old/claimed title.
        core_client
            .set_snapshot_for_test(make_snap(None, 0, "idle"))
            .await;
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &mut rstate,
        )
        .await;
        let claimed = store.get_thread("tb-claimed").unwrap().unwrap();
        assert_eq!(claimed.title, "Tab 1 Active Session");
        let fresh = store.get_thread("tb-fresh").unwrap().unwrap();
        assert_eq!(fresh.jsonl_title, "");
        assert_eq!(fresh.title, "demo");

        // 2. Self-heals an existing polluted jsonl_title when untouched (turn: 0, idle, no sid).
        let mut polluted = fresh.clone();
        polluted.jsonl_title = "Old Unclaimed Session".into();
        polluted.title = "Old Unclaimed Session".into();
        store.upsert_thread(&polluted).unwrap();
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &mut rstate,
        )
        .await;
        let self_healed = store.get_thread("tb-fresh").unwrap().unwrap();
        assert_eq!(self_healed.jsonl_title, "");
        assert_eq!(self_healed.title, "demo");

        // 3. Once keep.session_id attaches to a brand-new conversation with no summary yet,
        //    any stale jsonl_title is cleared.
        let mut stale_active = self_healed.clone();
        stale_active.jsonl_title = "Stale Before Sid".into();
        stale_active.title = "Stale Before Sid".into();
        store.upsert_thread(&stale_active).unwrap();
        core_client
            .set_snapshot_for_test(make_snap(Some("cid-new"), 1, "working"))
            .await;
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            tmp.path(),
            false,
            &mut rstate,
        )
        .await;
        let cleared_on_sid = store.get_thread("tb-fresh").unwrap().unwrap();
        assert_eq!(cleared_on_sid.jsonl_title, "");
        assert_eq!(cleared_on_sid.title, "demo");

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
            &mut rstate,
        )
        .await;
        let updated = store.get_thread("tb-fresh").unwrap().unwrap();
        assert_eq!(updated.jsonl_title, "Brand New Agy Task");
        assert_eq!(updated.title, "Brand New Agy Task");

        // 5. Unloading an untouched agy tab (turn: 0, idle, no sid) does not stamp old session_id.
        core_client
            .set_snapshot_for_test(make_snap(None, 0, "idle"))
            .await;
        assert!(
            unload_local_thread(
                &store,
                &core_client,
                &events,
                "core-test",
                "tb-fresh",
                false
            )
            .await
        );
        let unloaded = store.get_thread("tb-fresh").unwrap().unwrap();
        let snap = unloaded.snapshot.expect("dormant snapshot");
        assert_eq!(snap.agent, "agy");
        assert_eq!(snap.session_id, "");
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
        let mut rstate = ReconcileState::default();
        let now = now_ms();

        let make_snap = |tabs: Vec<CoreTab>, panes: Vec<CorePane>| CoreSnapshot {
            core_id: Some("core-test".into()),
            connected: true,
            spaces: vec![CoreSpace {
                id: "sp1".into(),
                name: "charts".into(),
                folder: "/tmp/charts".into(),
                tabs,
                ..Default::default()
            }],
            panes,
            ..Default::default()
        };

        let dormant_props = serde_json::json!({
            "snapshot": {
                "agent": "agy",
                "sessionId": "5d751876-9e21-4653-9dc7-ab9a0e874703",
                "cwd": "/tmp/charts-wt",
                "title": "Codex WebSocket 503 Error Causes",
                "capturedAt": now
            }
        });
        let tab1 = CoreTab {
            id: "tb-ghost".into(),
            space_id: "sp1".into(),
            index: 1,
            name: "charts".into(),
            named: true,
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
            &mut rstate,
        )
        .await;
        let rec = store.get_thread("tb-ghost").unwrap().unwrap();
        assert_eq!(rec.title, "Codex WebSocket 503 Error Causes");

        // Deleting in store creates tombstone; even if tab stays open in herdr-core, reconciler does NOT resurrect it
        store.delete_thread("tb-ghost").unwrap();
        reconcile_local_once(
            &store,
            &core_client,
            &git_pr,
            &events,
            "core-test",
            dir.path(),
            false,
            &mut rstate,
        )
        .await;
        assert!(store.get_thread("tb-ghost").unwrap().is_none());
        assert!(store.list_deleted_tabs().unwrap().contains("tb-ghost"));

        // Once herdr-core actually drops the tab, tombstone is pruned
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
            &mut rstate,
        )
        .await;
        assert!(store.list_deleted_tabs().unwrap().is_empty());
    }
}
