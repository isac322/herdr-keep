use crate::core_client::{CorePane, CoreSnapshot, CoreTerminal};
use crate::domain::path::canonical_folder_key;
use crate::domain::project::canonical_project_identity;
use crate::protocol::domain::{GitInfoRecord, ProjectRecord, ThreadRecord};
use crate::workers::reconciler::{detect_terminal_agent_kind, normalize_pane_status};
use crate::workers::sessions::clean_harness_title_lexical;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};

pub const RECENT_FAILED_TTL_MS: i64 = 5 * 60 * 1000;
pub const RECENT_FAILED_CAP: usize = 8;
const MAX_PARENT_DEPTH: usize = 32;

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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine: Option<String>,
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
pub struct ThreadGuards {
    pub can_archive: bool,
    pub can_auto_unload: bool,
    pub can_auto_settle: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub archive_blocked_reason: Option<String>,
    pub settle_needs_cascade_confirm: bool,
    pub active_child_count: usize,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EffectiveThreadView {
    pub tab_id: String,
    pub effective_status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_status_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_status_msg: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_status_progress: Option<u8>,
    pub own_status: String,
    pub effective_shelf: String,
    pub urgency: u8,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attention_reason: Option<String>,
    pub attention_source: String,
    pub children: ChildrenRollup,
    pub guards: ThreadGuards,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub recent_failed_children: Vec<ChildAgentView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detached_from_tab: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detached_terminal: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub struct ChildTickSignals {
    pub has_active_children: bool,
    pub has_attention_children: bool,
    pub has_new_unsettled_child: bool,
    pub child_failed: bool,
    pub active_child_addrs: Vec<String>,
}

#[derive(Default, Clone, Debug)]
pub struct LiveTerminalForest {
    children_by_tab: HashMap<String, Vec<ChildAgentView>>,
    tab_by_terminal: HashMap<String, String>,
    recent_failed_by_tab: HashMap<String, Vec<(i64, ChildAgentView)>>,
    acknowledged_failed_children: HashMap<String, HashSet<String>>,
    settled_child_snapshot: HashMap<String, HashSet<String>>,
    last_seen_children: HashMap<String, ChildAgentView>,
    detached_from_tab: HashMap<String, (String, String)>,
}

pub fn status_priority(status: &str) -> u8 {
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

fn effective_terminal_status(term: &CoreTerminal, pane: Option<&CorePane>) -> String {
    if term
        .reason
        .as_deref()
        .is_some_and(|r| r.eq_ignore_ascii_case("killed"))
    {
        return "idle".to_string();
    }
    let st = normalize_pane_status(pane, Some(term));
    if term.term_state == "finished" && term.exit_code.is_some_and(|c| c != 0) && st == "idle" {
        return "failed".to_string();
    }
    st
}

pub fn resolve_root_tab_static(
    start_parent_addr: &str,
    snap: &CoreSnapshot,
    pane_by_term: &HashMap<String, &CorePane>,
    live_tab_space: &HashMap<String, (String, String)>,
) -> Option<(String, usize)> {
    let mut cur_addr = start_parent_addr;
    let mut visited: HashSet<&str> = HashSet::new();
    for depth in 1..=MAX_PARENT_DEPTH {
        if !visited.insert(cur_addr) {
            return None;
        }
        if let Some(pane) = pane_by_term.get(cur_addr) {
            if live_tab_space.contains_key(&pane.tab) {
                return Some((pane.tab.clone(), depth));
            }
            return None;
        }
        let term = snap.terminals.get(cur_addr)?;
        if let Some(ref next_parent) = term.parent {
            cur_addr = next_parent.as_str();
            continue;
        }
        if let Some(tab_lbl) = term.labels.get("herdr.tab") {
            if live_tab_space.contains_key(tab_lbl) {
                return Some((tab_lbl.clone(), depth));
            }
        }
        return None;
    }
    None
}

type SnapshotTabMaps<'a> = (
    HashMap<String, (String, String)>,
    HashMap<String, &'a CorePane>,
);

fn collect_snapshot_maps(snap: &CoreSnapshot) -> SnapshotTabMaps<'_> {
    let mut live_tab_space = HashMap::new();
    for sp in &snap.spaces {
        if sp.machine.is_some() {
            continue;
        }
        for tab in &sp.tabs {
            live_tab_space.insert(tab.id.clone(), (sp.id.clone(), sp.folder.clone()));
        }
    }
    let mut pane_by_term = HashMap::new();
    for p in &snap.panes {
        if let Some(ref tid) = p.terminal {
            pane_by_term.insert(tid.clone(), p);
        }
    }
    (live_tab_space, pane_by_term)
}

pub fn detached_parent_tab_in_snapshot(
    snap: &CoreSnapshot,
    tab_id: &str,
    term_id: &str,
) -> Option<String> {
    let (live_tab_space, pane_by_term) = collect_snapshot_maps(snap);
    let parent_addr = snap.terminals.get(term_id)?.parent.as_deref()?;
    let (root_tab, _) = resolve_root_tab_static(parent_addr, snap, &pane_by_term, &live_tab_space)?;
    (root_tab != tab_id).then_some(root_tab)
}

pub fn descendant_terminals_in_snapshot(snap: &CoreSnapshot, tab_id: &str) -> Vec<String> {
    let (live_tab_space, pane_by_term) = collect_snapshot_maps(snap);
    let mut out = Vec::new();
    for term in snap.terminals.values() {
        if pane_by_term.contains_key(&term.address) {
            continue;
        }
        let Some(ref parent_addr) = term.parent else {
            continue;
        };
        if let Some((root_tab, _)) =
            resolve_root_tab_static(parent_addr, snap, &pane_by_term, &live_tab_space)
        {
            if root_tab == tab_id {
                out.push(term.address.clone());
            }
        }
    }
    out
}

pub fn active_descendant_tabs_in_snapshot(snap: &CoreSnapshot) -> HashSet<String> {
    let mut active = HashSet::new();
    let (live_tab_space, pane_by_term) = collect_snapshot_maps(snap);
    for term in snap.terminals.values() {
        if pane_by_term.contains_key(&term.address) {
            continue;
        }
        let Some(ref parent_addr) = term.parent else {
            continue;
        };
        if term.term_state == "finished" {
            continue;
        }
        let status = effective_terminal_status(term, None);
        if !matches!(
            status.as_str(),
            "working" | "pending_approval" | "awaiting_input"
        ) {
            continue;
        }
        if let Some((root_tab, _)) =
            resolve_root_tab_static(parent_addr, snap, &pane_by_term, &live_tab_space)
        {
            active.insert(root_tab);
        }
    }
    active
}

pub fn has_active_descendants_in_snapshot(snap: &CoreSnapshot, tab_id: &str) -> bool {
    active_descendant_tabs_in_snapshot(snap).contains(tab_id)
}

fn leaf_name(path: &str) -> Option<String> {
    let clean = path.trim().trim_end_matches(['/', '\\']);
    if clean.is_empty() {
        return None;
    }
    clean
        .rsplit(['/', '\\'])
        .next()
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn lookup_git_info<'a>(
    cwd: &str,
    git_cache: &'a BTreeMap<String, GitInfoRecord>,
) -> Option<&'a GitInfoRecord> {
    let trimmed = cwd.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some(gi) = git_cache.get(&format!("local::{trimmed}")) {
        return Some(gi);
    }
    let start = canonical_folder_key(trimmed)?;
    let mut cur = Some(std::path::Path::new(start.as_str()));
    while let Some(p) = cur {
        let key = format!("local::{}", p.to_string_lossy());
        if let Some(gi) = git_cache.get(&key) {
            return Some(gi);
        }
        cur = p.parent();
    }
    None
}

fn resolve_git_common_dir(
    cwd: &str,
    git_cache: &BTreeMap<String, GitInfoRecord>,
) -> Option<String> {
    let gi = lookup_git_info(cwd, git_cache)?;
    gi.common_dir
        .clone()
        .or_else(|| (!gi.root.is_empty()).then(|| gi.root.clone()))
}

fn resolve_git_branch(cwd: &str, git_cache: &BTreeMap<String, GitInfoRecord>) -> Option<String> {
    lookup_git_info(cwd, git_cache).and_then(|gi| gi.branch.clone())
}

fn is_same_or_descendant_path(child_canon: Option<&str>, parent_canon: Option<&str>) -> bool {
    let (Some(c), Some(p)) = (child_canon, parent_canon) else {
        return false;
    };
    if c == p {
        return true;
    }
    c.strip_prefix(p)
        .is_some_and(|rest| rest.starts_with('/') || rest.starts_with('\\'))
}

struct ProjectLookupIndex {
    by_common_dir: HashMap<String, String>,
    by_proj_id: HashMap<String, String>,
    by_canon_folder: HashMap<String, String>,
}

impl ProjectLookupIndex {
    fn new(
        projects: &BTreeMap<String, ProjectRecord>,
        git_cache: &BTreeMap<String, GitInfoRecord>,
    ) -> Self {
        let mut by_common_dir = HashMap::new();
        let mut by_proj_id = HashMap::new();
        let mut by_canon_folder = HashMap::new();
        for proj in projects.values() {
            if let Some(common) = resolve_git_common_dir(&proj.folder, git_cache) {
                by_common_dir
                    .entry(common)
                    .or_insert_with(|| proj.name.clone());
            }
            if let Some((pid, _)) = canonical_project_identity(&proj.folder) {
                by_proj_id.entry(pid).or_insert_with(|| proj.name.clone());
            }
            if let Some(ck) = canonical_folder_key(&proj.folder) {
                by_canon_folder
                    .entry(ck)
                    .or_insert_with(|| proj.name.clone());
            }
        }
        Self {
            by_common_dir,
            by_proj_id,
            by_canon_folder,
        }
    }

    fn resolve_for_cwd(
        &self,
        trimmed_cwd: &str,
        child_common: Option<&str>,
        child_proj_id: Option<&str>,
        child_cwd_canon: Option<&str>,
    ) -> Option<String> {
        if trimmed_cwd.is_empty() {
            return None;
        }
        if let Some(name) = child_common.and_then(|c| self.by_common_dir.get(c)) {
            return Some(name.clone());
        }
        if let Some(name) = child_proj_id.and_then(|p| self.by_proj_id.get(p)) {
            return Some(name.clone());
        }
        if let Some(name) = child_cwd_canon.and_then(|ck| self.by_canon_folder.get(ck)) {
            return Some(name.clone());
        }
        leaf_name(trimmed_cwd)
    }
}

fn child_display_name(term: &CoreTerminal, agent: &str) -> String {
    let candidates = [
        term.name.trim(),
        term.title.trim(),
        term.agent_title.trim(),
        term.labels
            .get("name")
            .map(String::as_str)
            .unwrap_or("")
            .trim(),
        term.first_message.as_deref().unwrap_or("").trim(),
    ];
    for c in candidates {
        if c.is_empty() {
            continue;
        }
        let cleaned = clean_harness_title_lexical(c, &term.cwd, "");
        if !cleaned.is_empty() {
            return cleaned;
        }
    }
    if !agent.is_empty() && agent != "shell" {
        agent.to_string()
    } else if !term.program.is_empty() {
        term.program.clone()
    } else {
        term.address.chars().take(8).collect()
    }
}

impl LiveTerminalForest {
    pub fn rebuild(
        &mut self,
        snap: &CoreSnapshot,
        threads: &BTreeMap<String, ThreadRecord>,
        projects: &BTreeMap<String, ProjectRecord>,
        git_cache: &BTreeMap<String, GitInfoRecord>,
        now_ms: i64,
    ) {
        self.prune_recent_failed(now_ms);
        self.children_by_tab.clear();
        self.tab_by_terminal.clear();
        self.detached_from_tab.clear();

        let mut live_tab_space: HashMap<String, (String, String)> = HashMap::new();
        let mut space_by_id: HashMap<String, (&str, &str)> = HashMap::new();
        for sp in &snap.spaces {
            if sp.machine.is_some() {
                continue;
            }
            space_by_id.insert(sp.id.clone(), (&sp.folder, &sp.name));
            for tab in &sp.tabs {
                live_tab_space.insert(tab.id.clone(), (sp.id.clone(), sp.folder.clone()));
            }
        }

        // Map every terminal directly rendered inside a pane to its owning tab.
        let mut pane_by_term: HashMap<String, &CorePane> = HashMap::new();
        let mut parent_tab_lead_cwd: HashMap<String, String> = HashMap::new();
        for p in &snap.panes {
            if let Some(ref tid) = p.terminal {
                pane_by_term.insert(tid.clone(), p);
                self.tab_by_terminal.insert(tid.clone(), p.tab.clone());
                if !p.cwd.is_empty() {
                    parent_tab_lead_cwd
                        .entry(p.tab.clone())
                        .or_insert_with(|| p.cwd.clone());
                }
            }
        }

        // Track detached tabs whose lead terminal still has `parent` pointing to another live tab.
        for p in &snap.panes {
            let Some(ref tid) = p.terminal else {
                continue;
            };
            let Some(term) = snap.terminals.get(tid) else {
                continue;
            };
            if let Some(ref parent_addr) = term.parent {
                if let Some((root_tab, _)) =
                    resolve_root_tab_static(parent_addr, snap, &pane_by_term, &live_tab_space)
                {
                    if root_tab != p.tab {
                        self.detached_from_tab
                            .insert(p.tab.clone(), (root_tab, tid.clone()));
                    }
                }
            }
        }

        let mut new_last_seen: HashMap<String, ChildAgentView> = HashMap::new();
        let mut proj_index: Option<ProjectLookupIndex> = None;

        for term in snap.terminals.values() {
            // Standalone / promoted pane terminals belong to their own tab, not as sub-agent tabs.
            if pane_by_term.contains_key(&term.address) {
                continue;
            }
            let Some(ref parent_addr) = term.parent else {
                // Keep standalone daemon/unowned shells invisible unless they have a parent or valid root tab.
                continue;
            };
            let Some((root_tab_id, depth)) =
                resolve_root_tab_static(parent_addr, snap, &pane_by_term, &live_tab_space)
            else {
                continue;
            };

            self.tab_by_terminal
                .insert(term.address.clone(), root_tab_id.clone());

            let parent_space_folder = live_tab_space
                .get(&root_tab_id)
                .map(|(_, f)| f.as_str())
                .unwrap_or("");
            let parent_cwd = parent_tab_lead_cwd
                .get(&root_tab_id)
                .map(String::as_str)
                .or_else(|| {
                    threads
                        .get(&root_tab_id)
                        .and_then(|r| r.snapshot.as_ref())
                        .map(|s| s.cwd.as_str())
                })
                .filter(|s| !s.is_empty())
                .unwrap_or(parent_space_folder);

            let parent_common = resolve_git_common_dir(parent_cwd, git_cache)
                .or_else(|| resolve_git_common_dir(parent_space_folder, git_cache));
            let parent_root_for_id = if !parent_space_folder.is_empty() {
                parent_space_folder
            } else {
                parent_cwd
            };
            let parent_proj_id = canonical_project_identity(parent_root_for_id).map(|(k, _)| k);

            let child_cwd = term.cwd.trim().to_string();
            let child_common = resolve_git_common_dir(&child_cwd, git_cache);
            let child_proj_id = canonical_project_identity(&child_cwd).map(|(k, _)| k);

            let parent_cwd_canon = canonical_folder_key(parent_cwd);
            let child_cwd_canon = canonical_folder_key(&child_cwd);
            let same_tree_subdir =
                is_same_or_descendant_path(child_cwd_canon.as_deref(), parent_cwd_canon.as_deref());
            let is_cross_project = if parent_common.is_some() && child_common.is_some() {
                parent_common != child_common
            } else if same_tree_subdir {
                false
            } else {
                child_proj_id.is_some()
                    && parent_proj_id.is_some()
                    && child_proj_id != parent_proj_id
            };
            let is_cross_worktree = !same_tree_subdir
                && !child_cwd.is_empty()
                && !parent_cwd.is_empty()
                && match (child_cwd_canon.as_deref(), parent_cwd_canon.as_deref()) {
                    (Some(cc), Some(pc)) => cc != pc,
                    _ => child_cwd != parent_cwd,
                };

            let agent = detect_terminal_agent_kind(term, None);
            let status = effective_terminal_status(term, None);
            let branch = resolve_git_branch(&child_cwd, git_cache)
                .or_else(|| term.labels.get("git.branch").cloned());
            let project_name = if child_cwd.is_empty() {
                None
            } else {
                proj_index
                    .get_or_insert_with(|| ProjectLookupIndex::new(projects, git_cache))
                    .resolve_for_cwd(
                        &child_cwd,
                        child_common.as_deref(),
                        child_proj_id.as_deref(),
                        child_cwd_canon.as_deref(),
                    )
            };
            let view = ChildAgentView {
                address: term.address.clone(),
                parent: Some(parent_addr.clone()),
                root_tab_id: root_tab_id.clone(),
                name: child_display_name(term, &agent),
                agent,
                cwd: child_cwd,
                project_name,
                branch,
                machine: snap.core_name.clone(),
                status,
                status_kind: (!term.status_kind.is_empty()).then(|| term.status_kind.clone()),
                status_msg: term.status_msg.clone(),
                status_progress: term.status_progress,
                term_state: term.term_state.clone(),
                exit_code: term.exit_code,
                reason: term.reason.clone(),
                working_since: term.working_since,
                changed_at: term.changed_at,
                created_ms: term.created_ms,
                is_cross_project,
                is_cross_worktree,
                is_detached: false,
                depth,
            };

            if view.status == "failed" {
                new_last_seen.insert(view.address.clone(), view.clone());
            }
            self.children_by_tab
                .entry(root_tab_id)
                .or_default()
                .push(view);
        }

        // Preserve recently failed children (`reason != killed` and `exit_code != 0`) after `rm`.
        for (addr, prev) in &self.last_seen_children {
            if prev.status == "failed"
                && !new_last_seen.contains_key(addr)
                && !snap.terminals.contains_key(addr)
                && live_tab_space.contains_key(&prev.root_tab_id)
            {
                let list = self
                    .recent_failed_by_tab
                    .entry(prev.root_tab_id.clone())
                    .or_default();
                if !list.iter().any(|(_, c)| c.address == prev.address) {
                    list.push((now_ms, prev.clone()));
                    if list.len() > RECENT_FAILED_CAP {
                        list.drain(0..(list.len() - RECENT_FAILED_CAP));
                    }
                }
            }
        }
        self.last_seen_children = new_last_seen;

        // Prune acknowledged failed child IDs once the child is no longer in live `failed` state.
        let children_by_tab = &self.children_by_tab;
        self.acknowledged_failed_children.retain(|tab_id, addrs| {
            let Some(items) = children_by_tab.get(tab_id) else {
                return false;
            };
            addrs.retain(|a| {
                items
                    .iter()
                    .any(|c| c.address == *a && c.status == "failed")
            });
            !addrs.is_empty()
        });

        for items in self.children_by_tab.values_mut() {
            items.sort_by(|a, b| {
                status_priority(&b.status)
                    .cmp(&status_priority(&a.status))
                    .then_with(|| a.created_ms.cmp(&b.created_ms))
                    .then_with(|| a.address.cmp(&b.address))
            });
        }
    }

    fn prune_recent_failed(&mut self, now_ms: i64) {
        self.recent_failed_by_tab.retain(|_, list| {
            list.retain(|(ts, _)| now_ms - *ts <= RECENT_FAILED_TTL_MS);
            !list.is_empty()
        });
    }

    pub fn clear_recent_failed(&mut self, tab_id: &str) -> bool {
        let removed_recent = self.recent_failed_by_tab.remove(tab_id).is_some();
        let failed_live: HashSet<String> = self
            .children_by_tab
            .get(tab_id)
            .map(|items| {
                items
                    .iter()
                    .filter(|c| c.status == "failed")
                    .map(|c| c.address.clone())
                    .collect()
            })
            .unwrap_or_default();
        let ack_changed = if failed_live.is_empty() {
            self.acknowledged_failed_children.remove(tab_id).is_some()
        } else {
            self.acknowledged_failed_children
                .insert(tab_id.to_string(), failed_live.clone())
                .as_ref()
                != Some(&failed_live)
        };
        removed_recent || ack_changed
    }

    pub fn record_settled_children(&mut self, tab_id: &str) {
        let active: HashSet<String> = self
            .children_by_tab
            .get(tab_id)
            .map(|items| {
                items
                    .iter()
                    .filter(|c| {
                        matches!(
                            c.status.as_str(),
                            "working" | "pending_approval" | "awaiting_input"
                        )
                    })
                    .map(|c| c.address.clone())
                    .collect()
            })
            .unwrap_or_default();
        if active.is_empty() {
            self.settled_child_snapshot.remove(tab_id);
        } else {
            self.settled_child_snapshot
                .insert(tab_id.to_string(), active);
        }
    }

    pub fn clear_settled_children(&mut self, tab_id: &str) {
        self.settled_child_snapshot.remove(tab_id);
    }

    pub fn remove_tab_state(&mut self, tab_id: &str) {
        self.recent_failed_by_tab.remove(tab_id);
        self.acknowledged_failed_children.remove(tab_id);
        self.settled_child_snapshot.remove(tab_id);
        self.children_by_tab.remove(tab_id);
        self.detached_from_tab.remove(tab_id);
    }

    pub fn active_child_addresses(&self, tab_id: &str) -> Vec<String> {
        self.children_by_tab
            .get(tab_id)
            .map(|items| {
                items
                    .iter()
                    .filter(|c| {
                        c.term_state != "finished"
                            && matches!(
                                c.status.as_str(),
                                "working" | "pending_approval" | "awaiting_input"
                            )
                    })
                    .map(|c| c.address.clone())
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn child_belongs_to_tab(&self, tab_id: &str, address: &str) -> bool {
        self.children_by_tab
            .get(tab_id)
            .is_some_and(|items| items.iter().any(|c| c.address == address))
    }

    pub fn child_signals_for_tab(&self, tab_id: &str) -> ChildTickSignals {
        let Some(items) = self.children_by_tab.get(tab_id) else {
            let recent_fail = self
                .recent_failed_by_tab
                .get(tab_id)
                .is_some_and(|v| !v.is_empty());
            return ChildTickSignals {
                child_failed: recent_fail,
                ..Default::default()
            };
        };
        let mut sig = ChildTickSignals::default();
        let baseline = self.settled_child_snapshot.get(tab_id);
        for c in items {
            let active = matches!(
                c.status.as_str(),
                "working" | "pending_approval" | "awaiting_input"
            );
            if active {
                sig.has_active_children = true;
                sig.active_child_addrs.push(c.address.clone());
                if let Some(snap_set) = baseline {
                    if !snap_set.contains(&c.address) {
                        sig.has_new_unsettled_child = true;
                    }
                }
            }
            if matches!(c.status.as_str(), "pending_approval" | "awaiting_input") {
                sig.has_attention_children = true;
            }
            if c.status == "failed"
                && !self
                    .acknowledged_failed_children
                    .get(tab_id)
                    .is_some_and(|s| s.contains(&c.address))
            {
                sig.child_failed = true;
            }
        }
        if !sig.child_failed
            && self
                .recent_failed_by_tab
                .get(tab_id)
                .is_some_and(|v| !v.is_empty())
        {
            sig.child_failed = true;
        }
        sig
    }

    pub fn project_thread(
        &self,
        tab_id: &str,
        rec: &ThreadRecord,
        settings: &Value,
        now_ms: i64,
    ) -> EffectiveThreadView {
        let items = self
            .children_by_tab
            .get(tab_id)
            .cloned()
            .unwrap_or_default();
        let recent_failed: Vec<ChildAgentView> = self
            .recent_failed_by_tab
            .get(tab_id)
            .map(|list| {
                list.iter()
                    .filter(|(ts, c)| {
                        now_ms - *ts <= RECENT_FAILED_TTL_MS
                            && !items.iter().any(|live| live.address == c.address)
                    })
                    .map(|(_, c)| c.clone())
                    .collect()
            })
            .unwrap_or_default();

        let rollup = build_rollup(items, &recent_failed);
        let detached_pair = self.detached_from_tab.get(tab_id).cloned();
        let mut view = project_with_rollup(rec, rollup, recent_failed, settings);
        if let Some((parent_tab, term_addr)) = detached_pair {
            view.detached_from_tab = Some(parent_tab);
            view.detached_terminal = Some(term_addr);
        }
        view
    }

    pub fn build_all_views(
        &self,
        threads: &BTreeMap<String, ThreadRecord>,
        settings: &Value,
        now_ms: i64,
    ) -> BTreeMap<String, EffectiveThreadView> {
        let mut out = BTreeMap::new();
        for (tid, rec) in threads {
            out.insert(tid.clone(), self.project_thread(tid, rec, settings, now_ms));
        }
        out
    }

    pub fn synthesize_from_thread_record(
        rec: &ThreadRecord,
        settings: &Value,
    ) -> EffectiveThreadView {
        project_with_rollup(rec, ChildrenRollup::default(), Vec::new(), settings)
    }
}

fn build_rollup(items: Vec<ChildAgentView>, recent_failed: &[ChildAgentView]) -> ChildrenRollup {
    let mut rollup = ChildrenRollup {
        total: items.len(),
        highest_status: "idle".to_string(),
        items,
        ..Default::default()
    };

    for c in &rollup.items {
        match c.status.as_str() {
            "working" => rollup.working += 1,
            "pending_approval" | "awaiting_input" => rollup.attention += 1,
            "failed" => rollup.failed += 1,
            "completed" | "plan_ready" => rollup.done += 1,
            _ => rollup.idle += 1,
        }
        if c.is_cross_project {
            rollup.has_cross_project = true;
        }
        if status_priority(&c.status) > status_priority(&rollup.highest_status) {
            rollup.highest_status = c.status.clone();
            rollup.highest_status_kind = c.status_kind.clone();
            rollup.highest_status_msg = c.status_msg.clone();
        }
    }
    for rf in recent_failed {
        rollup.failed += 1;
        if rf.is_cross_project {
            rollup.has_cross_project = true;
        }
        if status_priority(&rf.status) > status_priority(&rollup.highest_status) {
            rollup.highest_status = rf.status.clone();
            rollup.highest_status_kind = rf.status_kind.clone();
            rollup.highest_status_msg = rf.status_msg.clone();
        }
    }
    rollup.has_active = rollup.working > 0 || rollup.attention > 0;
    rollup
}

fn effective_shelf_str(rec: &ThreadRecord) -> &'static str {
    if rec.archived_at.is_some() {
        "archived"
    } else if rec.snoozed_until.is_some() && !rec.woke_from_snooze {
        "snoozed"
    } else if rec.settled {
        "settled"
    } else if rec.pinned_at.is_some() {
        "pinned"
    } else {
        "active"
    }
}

fn find_highest_child<'a>(
    items: &'a [ChildAgentView],
    recent_failed: &'a [ChildAgentView],
) -> Option<&'a ChildAgentView> {
    items
        .iter()
        .chain(recent_failed.iter())
        .max_by(|a, b| status_priority(&a.status).cmp(&status_priority(&b.status)))
}

fn project_with_rollup(
    rec: &ThreadRecord,
    rollup: ChildrenRollup,
    recent_failed: Vec<ChildAgentView>,
    settings: &Value,
) -> EffectiveThreadView {
    let own_status = rec.last_status.clone();
    let own_prio = status_priority(&own_status);
    let child_prio = status_priority(&rollup.highest_status);

    let (
        effective_status,
        effective_status_kind,
        effective_status_msg,
        effective_status_progress,
        attention_source,
    ) = if child_prio > own_prio {
        let best_child = find_highest_child(&rollup.items, &recent_failed);
        let src = if matches!(
            rollup.highest_status.as_str(),
            "pending_approval" | "awaiting_input" | "failed" | "plan_ready"
        ) {
            "child"
        } else {
            "none"
        };
        (
            rollup.highest_status.clone(),
            rollup.highest_status_kind.clone(),
            rollup.highest_status_msg.clone(),
            best_child.and_then(|c| c.status_progress),
            src.to_string(),
        )
    } else {
        let src = if matches!(
            own_status.as_str(),
            "pending_approval" | "awaiting_input" | "failed" | "plan_ready"
        ) {
            "self"
        } else {
            "none"
        };
        (
            own_status.clone(),
            rec.status_kind.clone(),
            rec.status_msg.clone(),
            rec.status_progress,
            src.to_string(),
        )
    };

    let shelf = effective_shelf_str(rec).to_string();
    let ux_group_attention = settings
        .get("uxGroupAttention")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let (urgency, attention_reason) =
        if matches!(shelf.as_str(), "archived" | "settled" | "snoozed") {
            (0, None)
        } else if matches!(
            effective_status.as_str(),
            "pending_approval" | "awaiting_input" | "failed" | "plan_ready"
        ) {
            (1, Some(effective_status.clone()))
        } else if rec.woke_from_snooze {
            (1, Some("woke".to_string()))
        } else if ux_group_attention && (rec.unread || effective_status == "completed") {
            (
                1,
                Some(if rec.unread { "unread" } else { "completed" }.to_string()),
            )
        } else {
            (0, None)
        };

    let own_busy = matches!(
        own_status.as_str(),
        "working" | "pending_approval" | "awaiting_input"
    );
    let active_child_count = rollup.working + rollup.attention;
    let any_busy = own_busy || active_child_count > 0;
    let archive_blocked_reason = if own_busy {
        Some("self_busy".to_string())
    } else if rollup.attention > 0 {
        Some("child_attention".to_string())
    } else if rollup.working > 0 {
        Some("child_working".to_string())
    } else {
        None
    };

    let guards = ThreadGuards {
        can_archive: !any_busy,
        can_auto_unload: !any_busy,
        can_auto_settle: !any_busy,
        archive_blocked_reason,
        settle_needs_cascade_confirm: active_child_count > 0,
        active_child_count,
    };

    EffectiveThreadView {
        tab_id: rec.id.clone(),
        effective_status,
        effective_status_kind,
        effective_status_msg,
        effective_status_progress,
        own_status,
        effective_shelf: shelf,
        urgency,
        attention_reason,
        attention_source,
        children: rollup,
        guards,
        recent_failed_children: recent_failed,
        detached_from_tab: None,
        detached_terminal: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core_client::CoreTab;
    use serde_json::json;

    fn mk_snap() -> CoreSnapshot {
        CoreSnapshot {
            connected: true,
            spaces: vec![crate::core_client::CoreSpace {
                id: "sp1".into(),
                name: "repo".into(),
                folder: "/tmp/repo".into(),
                tabs: vec![CoreTab {
                    id: "tb1".into(),
                    space_id: "sp1".into(),
                    index: 1,
                    name: "Main".into(),
                    active: true,
                    ..Default::default()
                }],
                ..Default::default()
            }],
            panes: vec![CorePane {
                pane: "p1".into(),
                tab: "tb1".into(),
                space: "sp1".into(),
                terminal: Some("t-lead".into()),
                cwd: "/tmp/repo".into(),
                ..Default::default()
            }],
            terminals: BTreeMap::from([
                (
                    "t-lead".into(),
                    CoreTerminal {
                        address: "t-lead".into(),
                        status: "idle".into(),
                        term_state: "live".into(),
                        cwd: "/tmp/repo".into(),
                        program: "claude".into(),
                        ..Default::default()
                    },
                ),
                (
                    "t-sub-1".into(),
                    CoreTerminal {
                        address: "t-sub-1".into(),
                        parent: Some("t-lead".into()),
                        name: "Researcher".into(),
                        status: "working".into(),
                        term_state: "live".into(),
                        cwd: "/tmp/other-proj".into(),
                        program: "codex".into(),
                        created_ms: Some(100),
                        ..Default::default()
                    },
                ),
                (
                    "t-sub-2".into(),
                    CoreTerminal {
                        address: "t-sub-2".into(),
                        parent: Some("t-sub-1".into()),
                        name: "Nested".into(),
                        status: "pending_approval".into(),
                        status_kind: "permission".into(),
                        status_msg: Some("Allow rm?".into()),
                        term_state: "live".into(),
                        cwd: "/tmp/repo".into(),
                        program: "omp".into(),
                        created_ms: Some(200),
                        ..Default::default()
                    },
                ),
            ]),
            ..Default::default()
        }
    }

    #[test]
    fn resolves_nested_parent_chain_with_cycle_protection_and_cross_project() {
        let mut snap = mk_snap();
        // Inject a cyclic orphan chain: t-cyc-a <-> t-cyc-b
        snap.terminals.insert(
            "t-cyc-a".into(),
            CoreTerminal {
                address: "t-cyc-a".into(),
                parent: Some("t-cyc-b".into()),
                ..Default::default()
            },
        );
        snap.terminals.insert(
            "t-cyc-b".into(),
            CoreTerminal {
                address: "t-cyc-b".into(),
                parent: Some("t-cyc-a".into()),
                ..Default::default()
            },
        );

        let mut threads = BTreeMap::new();
        threads.insert(
            "tb1".into(),
            ThreadRecord {
                id: "tb1".into(),
                space_id: "sp1".into(),
                title: "Main".into(),
                last_status: "idle".into(),
                ..Default::default()
            },
        );
        let mut projects = BTreeMap::new();
        projects.insert(
            "local::/tmp/repo".into(),
            ProjectRecord {
                key: "local::/tmp/repo".into(),
                folder: "/tmp/repo".into(),
                name: "repo".into(),
                machine: None,
                custom_name: false,
                color: None,
                custom_color: false,
                favicon_path: String::new(),
                favicon_checked_at: 0,
                sort_order: 0,
                created_at: 0,
                updated_at: 0,
                archived_at: None,
            },
        );

        let mut forest = LiveTerminalForest::default();
        forest.rebuild(&snap, &threads, &projects, &BTreeMap::new(), 1_000);

        let view = forest.project_thread("tb1", &threads["tb1"], &json!({}), 1_000);
        assert_eq!(view.children.total, 2);
        assert_eq!(view.children.working, 1);
        assert_eq!(view.children.attention, 1);
        assert_eq!(view.effective_status, "pending_approval");
        assert_eq!(view.attention_source, "child");
        assert!(!view.guards.can_archive);
        assert!(!view.guards.can_auto_unload);
        assert!(!view.guards.can_auto_settle);
        assert!(view.guards.settle_needs_cascade_confirm);
        assert!(view.children.has_cross_project);
        assert_eq!(view.children.items[0].address, "t-sub-2");
        assert_eq!(view.children.items[0].depth, 2);
        assert_eq!(view.children.items[1].address, "t-sub-1");
        assert_eq!(view.children.items[1].depth, 1);
        assert!(view.children.items[1].is_cross_project);
    }

    #[test]
    fn locked_default_does_not_elevate_unread_or_completed() {
        let forest = LiveTerminalForest::default();
        let rec = ThreadRecord {
            id: "tb1".into(),
            space_id: "sp1".into(),
            last_status: "completed".into(),
            unread: true,
            ..Default::default()
        };
        let v_locked = forest.project_thread("tb1", &rec, &json!({}), 100);
        assert_eq!(v_locked.urgency, 0);
        let v_opt_in =
            forest.project_thread("tb1", &rec, &json!({ "uxGroupAttention": true }), 100);
        assert_eq!(v_opt_in.urgency, 1);
        assert_eq!(v_opt_in.attention_reason.as_deref(), Some("unread"));
    }

    #[test]
    fn captures_failed_child_into_recent_failed_until_ttl_or_clear() {
        let mut snap = mk_snap();
        snap.terminals.get_mut("t-sub-1").unwrap().term_state = "finished".into();
        snap.terminals.get_mut("t-sub-1").unwrap().exit_code = Some(2);
        snap.terminals.get_mut("t-sub-1").unwrap().status = "failed".into();

        // Killed child must never become failed
        snap.terminals.insert(
            "t-sub-killed".into(),
            CoreTerminal {
                address: "t-sub-killed".into(),
                parent: Some("t-lead".into()),
                term_state: "finished".into(),
                exit_code: Some(137),
                reason: Some("killed".into()),
                status: "idle".into(),
                ..Default::default()
            },
        );

        let mut threads = BTreeMap::new();
        threads.insert(
            "tb1".into(),
            ThreadRecord {
                id: "tb1".into(),
                space_id: "sp1".into(),
                last_status: "idle".into(),
                ..Default::default()
            },
        );
        let mut forest = LiveTerminalForest::default();
        forest.rebuild(&snap, &threads, &BTreeMap::new(), &BTreeMap::new(), 1_000);
        assert_eq!(
            forest
                .project_thread("tb1", &threads["tb1"], &json!({}), 1_000)
                .children
                .failed,
            1
        );

        // Simulate `rm`: remove both t-sub-1 and t-sub-killed
        snap.terminals.remove("t-sub-1");
        snap.terminals.remove("t-sub-killed");
        forest.rebuild(&snap, &threads, &BTreeMap::new(), &BTreeMap::new(), 2_000);

        let v = forest.project_thread("tb1", &threads["tb1"], &json!({}), 2_000);
        assert_eq!(v.recent_failed_children.len(), 1);
        assert_eq!(v.recent_failed_children[0].address, "t-sub-1");

        // After TTL, recent failed expires
        forest.rebuild(
            &snap,
            &threads,
            &BTreeMap::new(),
            &BTreeMap::new(),
            2_000 + RECENT_FAILED_TTL_MS + 1,
        );
        let v2 = forest.project_thread(
            "tb1",
            &threads["tb1"],
            &json!({}),
            2_000 + RECENT_FAILED_TTL_MS + 1,
        );
        assert!(v2.recent_failed_children.is_empty());
    }

    #[test]
    fn acknowledged_failed_child_stays_settled_and_subdirs_not_cross_project() {
        let mut snap = mk_snap();
        snap.terminals.insert(
            "t-subdir-fail".into(),
            CoreTerminal {
                address: "t-subdir-fail".into(),
                parent: Some("t-lead".into()),
                cwd: "/tmp/repo/server".into(),
                term_state: "finished".into(),
                exit_code: Some(1),
                status: "failed".into(),
                ..Default::default()
            },
        );
        snap.terminals.insert(
            "t-wt".into(),
            CoreTerminal {
                address: "t-wt".into(),
                parent: Some("t-lead".into()),
                cwd: "/tmp/repo-wt-1".into(),
                term_state: "live".into(),
                status: "working".into(),
                ..Default::default()
            },
        );

        let mut git_cache = BTreeMap::new();
        git_cache.insert(
            "local::/tmp/repo".into(),
            GitInfoRecord {
                cwd: "/tmp/repo".into(),
                root: "/tmp/repo".into(),
                common_dir: Some("/tmp/repo/.git".into()),
                is_git: true,
                branch: Some("main".into()),
                ..Default::default()
            },
        );
        git_cache.insert(
            "local::/tmp/repo-wt-1".into(),
            GitInfoRecord {
                cwd: "/tmp/repo-wt-1".into(),
                root: "/tmp/repo-wt-1".into(),
                common_dir: Some("/tmp/repo/.git".into()),
                is_git: true,
                is_worktree: true,
                branch: Some("feat/wt".into()),
                ..Default::default()
            },
        );

        let mut threads = BTreeMap::new();
        threads.insert(
            "tb1".into(),
            ThreadRecord {
                id: "tb1".into(),
                space_id: "sp1".into(),
                settled: true,
                last_status: "idle".into(),
                ..Default::default()
            },
        );

        let mut forest = LiveTerminalForest::default();
        forest.rebuild(&snap, &threads, &BTreeMap::new(), &git_cache, 1_000);
        // Before acknowledging, live failed child signals child_failed = true
        assert!(forest.child_signals_for_tab("tb1").child_failed);
        // After settle/acknowledge, live failed child stays acknowledged across rebuilds
        forest.clear_recent_failed("tb1");
        forest.rebuild(&snap, &threads, &BTreeMap::new(), &git_cache, 2_000);
        assert!(!forest.child_signals_for_tab("tb1").child_failed);

        let view = forest.project_thread("tb1", &threads["tb1"], &json!({}), 2_000);
        let sub_item = view
            .children
            .items
            .iter()
            .find(|c| c.address == "t-subdir-fail")
            .unwrap();
        assert!(!sub_item.is_cross_project);
        assert!(!sub_item.is_cross_worktree);
        let wt_item = view
            .children
            .items
            .iter()
            .find(|c| c.address == "t-wt")
            .unwrap();
        assert!(!wt_item.is_cross_project);
        assert!(wt_item.is_cross_worktree);
        assert_eq!(wt_item.branch.as_deref(), Some("feat/wt"));
    }

    #[test]
    fn child_display_name_strips_pi_and_braille_spinner_prefixes() {
        let mut term = CoreTerminal {
            address: "t-sub-spin".into(),
            title: "π ⠸ Researcher".into(),
            agent_title: "π ⣠ Fallback".into(),
            agent: "omp".into(),
            cwd: "/tmp/proj".into(),
            ..Default::default()
        };
        assert_eq!(child_display_name(&term, "omp"), "Researcher");

        term.title = "π ⠋".into();
        term.agent_title = String::new();
        assert_eq!(child_display_name(&term, "omp"), "omp");
    }
}
