use crate::core_client::{CorePane, CoreSnapshot, CoreTerminal};
use crate::domain::path::canonical_folder_key;
use crate::domain::project::canonical_project_identity;
use crate::protocol::domain::{GitInfoRecord, ProjectRecord, ThreadRecord};
use crate::workers::reconciler::{detect_terminal_agent_kind, normalize_pane_status};
use crate::workers::sessions::clean_harness_title_lexical;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};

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
    recent_failed_by_tab: HashMap<String, BTreeMap<String, ChildAgentView>>,
    // The bool distinguishes an ended failure from a live OSC error at the same address.
    acknowledged_failed_children: HashMap<String, HashMap<String, bool>>,
    settled_child_snapshot: HashMap<String, HashMap<String, String>>,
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

/// Root tabs that still own pane-less live sub-agents, from one pass over the snapshot.
/// `active` is the subset whose descendant is working or waiting on the user.
#[derive(Default)]
pub struct DescendantTabs {
    pub live: HashSet<String>,
    pub active: HashSet<String>,
}

pub fn descendant_tabs_in_snapshot(snap: &CoreSnapshot) -> DescendantTabs {
    let mut out = DescendantTabs::default();
    for_each_live_descendant(snap, |term, root_tab| {
        if matches!(
            effective_terminal_status(term, None).as_str(),
            "working" | "pending_approval" | "awaiting_input"
        ) {
            out.active.insert(root_tab.clone());
        }
        out.live.insert(root_tab);
        true
    });
    out
}

/// One tab's check; stops at the first live pane-less descendant instead of building every tab's set.
pub(crate) fn has_live_descendants_in_snapshot(snap: &CoreSnapshot, tab_id: &str) -> bool {
    let mut found = false;
    for_each_live_descendant(snap, |_, root_tab| {
        found = root_tab == tab_id;
        !found
    });
    found
}

/// Visits each live terminal without a pane that resolves to a root tab; `visit` returns false to stop.
fn for_each_live_descendant(
    snap: &CoreSnapshot,
    mut visit: impl FnMut(&CoreTerminal, String) -> bool,
) {
    let (live_tab_space, pane_by_term) = collect_snapshot_maps(snap);
    for term in snap.terminals.values() {
        if term.term_state == "finished" || pane_by_term.contains_key(&term.address) {
            continue;
        }
        let Some(parent_addr) = &term.parent else {
            continue;
        };
        let Some((root_tab, _)) =
            resolve_root_tab_static(parent_addr, snap, &pane_by_term, &live_tab_space)
        else {
            continue;
        };
        if !visit(term, root_tab) {
            return;
        }
    }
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
        (term.name.trim(), true),
        (term.title.trim(), false),
        (term.agent_title.trim(), false),
        (
            term.labels
                .get("name")
                .map(String::as_str)
                .unwrap_or("")
                .trim(),
            true,
        ),
        (term.first_message.as_deref().unwrap_or("").trim(), false),
    ];
    for (c, explicit) in candidates {
        if c.is_empty() {
            continue;
        }
        if explicit {
            return c.to_string();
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
        _now_ms: i64,
    ) {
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
        // The lead is the tab's first pane with a terminal, the same one `thread.reattach_child`
        // moves back, so a later pane holding another parent's child cannot change the parent.
        let mut lead_seen: HashSet<&str> = HashSet::new();
        for p in &snap.panes {
            let Some(ref tid) = p.terminal else {
                continue;
            };
            if !lead_seen.insert(p.tab.as_str()) {
                continue;
            }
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
            let finished = term.term_state == "finished";
            if finished
                && (!term.agent_at_exit
                    || term.exit_code.is_none_or(|code| code == 0)
                    || term
                        .reason
                        .as_deref()
                        .is_some_and(|r| r.eq_ignore_ascii_case("killed"))
                    || self
                        .acknowledged_failed_children
                        .get(&root_tab_id)
                        .and_then(|acks| acks.get(&term.address))
                        == Some(&true)
                    || self
                        .recent_failed_by_tab
                        .get(&root_tab_id)
                        .is_some_and(|pending| pending.contains_key(&term.address)))
            {
                continue;
            }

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
            let status = if finished {
                "failed".to_string()
            } else {
                effective_terminal_status(term, None)
            };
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

            if finished {
                self.recent_failed_by_tab
                    .entry(root_tab_id)
                    .or_default()
                    .insert(term.address.clone(), view);
            } else {
                self.children_by_tab
                    .entry(root_tab_id)
                    .or_default()
                    .push(view);
            }
        }

        let children_by_tab = &self.children_by_tab;
        // A terminal Core recovered in place is live again: its earlier failure is no longer pending.
        let live_addrs: HashSet<&str> = children_by_tab
            .values()
            .flatten()
            .map(|child| child.address.as_str())
            .collect();
        self.recent_failed_by_tab.retain(|_, pending| {
            pending.retain(|address, _| !live_addrs.contains(address.as_str()));
            !pending.is_empty()
        });
        self.acknowledged_failed_children.retain(|tab_id, addrs| {
            addrs.retain(|address, finished| {
                let live = children_by_tab
                    .get(tab_id)
                    .and_then(|items| items.iter().find(|child| child.address == *address));
                if *finished {
                    live.is_none()
                } else {
                    live.is_some_and(|child| child.status == "failed")
                }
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

        // Ratchet shelved child snapshots down so resolved attention can re-trigger on a new alert,
        // while pre-existing blocked/working children remain suppressed.
        // Wait until Core connection, app document, and terminal snapshot have all loaded so an
        // early empty rebuild during startup or after terminal.list failure never discards imported baselines.
        if snap.connected
            && snap.doc_loaded
            && snap.doc_version.unwrap_or(0) > 0
            && snap.terminals_loaded
        {
            self.settled_child_snapshot.retain(|tab_id, baseline| {
                let Some(items) = self.children_by_tab.get(tab_id) else {
                    return false;
                };
                baseline.retain(|addr, prev_status| {
                    let Some(cur) = items.iter().find(|c| c.address == *addr) else {
                        return false;
                    };
                    match cur.status.as_str() {
                        "working" => {
                            *prev_status = "working".to_string();
                            true
                        }
                        "pending_approval" | "awaiting_input" => true,
                        _ => false,
                    }
                });
                !baseline.is_empty()
            });
        }
    }

    pub fn clear_recent_failed(&mut self, tab_id: &str) -> bool {
        let mut changed = false;
        if let Some(items) = self.children_by_tab.get(tab_id) {
            for child in items.iter().filter(|child| child.status == "failed") {
                let acks = self
                    .acknowledged_failed_children
                    .entry(tab_id.to_string())
                    .or_default();
                if acks.get(&child.address) != Some(&false) {
                    acks.insert(child.address.clone(), false);
                    changed = true;
                }
            }
        }
        if let Some(pending) = self.recent_failed_by_tab.remove(tab_id) {
            self.acknowledged_failed_children
                .entry(tab_id.to_string())
                .or_default()
                .extend(pending.into_keys().map(|address| (address, true)));
            changed = true;
        }
        changed
    }

    pub fn has_pending_child_failure(&self, tab_id: &str) -> bool {
        self.recent_failed_by_tab.contains_key(tab_id)
            || self.children_by_tab.get(tab_id).is_some_and(|items| {
                let acks = self.acknowledged_failed_children.get(tab_id);
                items.iter().any(|child| unacked_live_failure(child, acks))
            })
    }

    pub fn record_settled_children(&mut self, tab_id: &str) {
        let active: HashMap<String, String> = self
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
                    .map(|c| (c.address.clone(), c.status.clone()))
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

    pub fn import_settled_children(&mut self, map: HashMap<String, HashMap<String, String>>) {
        self.settled_child_snapshot = map;
        self.settled_child_snapshot.retain(|_, m| !m.is_empty());
    }

    pub fn settled_children_for_tab(&self, tab_id: &str) -> Option<&HashMap<String, String>> {
        self.settled_child_snapshot.get(tab_id)
    }

    pub fn settled_child_tab_ids(&self) -> Vec<String> {
        self.settled_child_snapshot.keys().cloned().collect()
    }

    pub fn export_settled_children(&self) -> &HashMap<String, HashMap<String, String>> {
        &self.settled_child_snapshot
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
                        matches!(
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
        let mut sig = ChildTickSignals {
            child_failed: self.has_pending_child_failure(tab_id),
            ..Default::default()
        };
        let Some(items) = self.children_by_tab.get(tab_id) else {
            return sig;
        };
        let baseline = self.settled_child_snapshot.get(tab_id);
        for c in items {
            let active = matches!(
                c.status.as_str(),
                "working" | "pending_approval" | "awaiting_input"
            );
            if active {
                sig.has_active_children = true;
                sig.active_child_addrs.push(c.address.clone());
                if let Some(snap_map) = baseline {
                    if !snap_map.contains_key(&c.address) {
                        sig.has_new_unsettled_child = true;
                    }
                }
            }
            if matches!(c.status.as_str(), "pending_approval" | "awaiting_input") {
                let is_new_or_escalated = baseline.is_none_or(|snap_map| {
                    snap_map.get(&c.address).map(String::as_str) != Some(c.status.as_str())
                });
                if is_new_or_escalated {
                    sig.has_attention_children = true;
                }
            }
        }
        sig
    }

    pub fn project_thread(
        &self,
        tab_id: &str,
        rec: &ThreadRecord,
        settings: &Value,
        _now_ms: i64,
    ) -> EffectiveThreadView {
        let items = self
            .children_by_tab
            .get(tab_id)
            .map(Vec::as_slice)
            .unwrap_or_default();
        let recent_failed: Vec<ChildAgentView> = self
            .recent_failed_by_tab
            .get(tab_id)
            .map(|pending| pending.values().cloned().collect())
            .unwrap_or_default();
        let acks = self.acknowledged_failed_children.get(tab_id);
        let rollup = build_rollup(items, &recent_failed, acks);
        let mut view = project_with_rollup(
            rec,
            rollup,
            recent_failed,
            settings,
            acks,
            self.has_pending_child_failure(tab_id),
        );
        if let Some((parent_tab, term_addr)) = self.detached_from_tab.get(tab_id) {
            view.detached_from_tab = Some(parent_tab.clone());
            view.detached_terminal = Some(term_addr.clone());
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
        project_with_rollup(
            rec,
            ChildrenRollup::default(),
            Vec::new(),
            settings,
            None,
            false,
        )
    }
}

fn unacked_live_failure(child: &ChildAgentView, acks: Option<&HashMap<String, bool>>) -> bool {
    child.status == "failed" && acks.and_then(|acks| acks.get(&child.address)) != Some(&false)
}

fn build_rollup(
    items: &[ChildAgentView],
    recent_failed: &[ChildAgentView],
    acks: Option<&HashMap<String, bool>>,
) -> ChildrenRollup {
    let mut rollup = ChildrenRollup {
        total: items.len(),
        highest_status: "idle".to_string(),
        items: items.to_vec(),
        ..Default::default()
    };

    for c in &rollup.items {
        match c.status.as_str() {
            "working" => rollup.working += 1,
            "pending_approval" | "awaiting_input" => rollup.attention += 1,
            "failed" if unacked_live_failure(c, acks) => rollup.failed += 1,
            "completed" | "plan_ready" => rollup.done += 1,
            _ => rollup.idle += 1,
        }
        if c.is_cross_project {
            rollup.has_cross_project = true;
        }
        if (c.status != "failed" || unacked_live_failure(c, acks))
            && status_priority(&c.status) > status_priority(&rollup.highest_status)
        {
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
    acks: Option<&HashMap<String, bool>>,
) -> Option<&'a ChildAgentView> {
    items
        .iter()
        .filter(|c| c.status != "failed" || unacked_live_failure(c, acks))
        .chain(recent_failed.iter())
        .max_by(|a, b| status_priority(&a.status).cmp(&status_priority(&b.status)))
}

fn project_with_rollup(
    rec: &ThreadRecord,
    rollup: ChildrenRollup,
    recent_failed: Vec<ChildAgentView>,
    settings: &Value,
    acks: Option<&HashMap<String, bool>>,
    pending_child_failure: bool,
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
        let best_child = find_highest_child(&rollup.items, &recent_failed, acks);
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
        } else if rec.woke_from_snooze && effective_status != "working" {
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
    let can_unload_or_archive = !own_busy && rollup.total == 0;
    let archive_blocked_reason = if own_busy {
        Some("self_busy".to_string())
    } else if rollup.attention > 0 {
        Some("child_attention".to_string())
    } else if rollup.working > 0 {
        Some("child_working".to_string())
    } else if rollup.total > 0 {
        Some("children_active".to_string())
    } else {
        None
    };

    let guards = ThreadGuards {
        can_archive: can_unload_or_archive,
        can_auto_unload: can_unload_or_archive,
        can_auto_settle: !any_busy && !pending_child_failure,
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
            doc_loaded: true,
            doc_version: Some(1),
            terminals_loaded: true,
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
                icon: None,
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
    fn woke_attention_suppressed_while_working_and_outranked_by_blocked_or_failed() {
        let forest = LiveTerminalForest::default();
        let base = ThreadRecord {
            id: "tb1".into(),
            space_id: "sp1".into(),
            woke_from_snooze: true,
            ..Default::default()
        };

        let v_idle = forest.project_thread("tb1", &base, &json!({}), 100);
        assert_eq!(v_idle.urgency, 1);
        assert_eq!(v_idle.attention_reason.as_deref(), Some("woke"));

        let v_working = forest.project_thread(
            "tb1",
            &ThreadRecord {
                last_status: "working".into(),
                ..base.clone()
            },
            &json!({}),
            100,
        );
        assert_eq!(v_working.urgency, 0);
        assert_eq!(v_working.attention_reason, None);

        for status in ["pending_approval", "failed"] {
            let v_urgent = forest.project_thread(
                "tb1",
                &ThreadRecord {
                    last_status: status.into(),
                    ..base.clone()
                },
                &json!({}),
                100,
            );
            assert_eq!(v_urgent.urgency, 1);
            assert_eq!(v_urgent.attention_reason.as_deref(), Some(status));
        }
    }

    #[test]
    fn ended_agent_failures_survive_removal_until_acknowledged() {
        let mut snap = mk_snap();
        let child = snap.terminals.get_mut("t-sub-1").unwrap();
        child.term_state = "finished".into();
        child.exit_code = Some(1);
        child.agent_at_exit = true;
        child.status = "failed".into();
        let grandchild = snap.terminals.get_mut("t-sub-2").unwrap();
        grandchild.status = "idle".into();
        grandchild.status_kind.clear();
        grandchild.status_msg = None;

        snap.terminals.insert(
            "t-helper".into(),
            CoreTerminal {
                address: "t-helper".into(),
                parent: Some("t-lead".into()),
                term_state: "finished".into(),
                exit_code: Some(1),
                status: "failed".into(),
                ..Default::default()
            },
        );

        // Killed child must never become failed
        snap.terminals.insert(
            "t-sub-killed".into(),
            CoreTerminal {
                address: "t-sub-killed".into(),
                parent: Some("t-lead".into()),
                term_state: "finished".into(),
                exit_code: Some(137),
                agent_at_exit: true,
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
        let retained = forest.project_thread("tb1", &threads["tb1"], &json!({}), 1_000);
        assert_eq!(retained.children.failed, 1);
        assert_eq!(
            retained.children.total, 1,
            "only the live grandchild remains"
        );
        assert_eq!(retained.recent_failed_children[0].address, "t-sub-1");
        assert!(!retained.guards.can_auto_settle);
        assert!(!retained.guards.can_auto_unload);
        assert!(!retained.guards.can_archive);
        assert!(!retained.guards.settle_needs_cascade_confirm);

        // Removing the failed agent and its idle descendant does not clear the pending failure.
        snap.terminals.remove("t-sub-1");
        snap.terminals.remove("t-sub-2");
        forest.rebuild(&snap, &threads, &BTreeMap::new(), &BTreeMap::new(), 400_000);

        let v = forest.project_thread("tb1", &threads["tb1"], &json!({}), 400_000);
        assert_eq!(v.recent_failed_children.len(), 1);
        assert_eq!(v.recent_failed_children[0].address, "t-sub-1");
        assert!(forest.child_signals_for_tab("tb1").child_failed);
        assert!(!v.guards.can_auto_settle);
        assert!(v.guards.can_auto_unload);
        assert!(forest.clear_recent_failed("tb1"));
        assert!(!forest.child_signals_for_tab("tb1").child_failed);
        let acknowledged = forest.project_thread("tb1", &threads["tb1"], &json!({}), 400_000);
        assert!(acknowledged.guards.can_auto_settle);
    }

    #[test]
    fn pending_failure_clears_when_the_same_terminal_is_live_again() {
        let mut snap = mk_snap();
        let child = snap.terminals.get_mut("t-sub-1").unwrap();
        child.term_state = "finished".into();
        child.exit_code = Some(1);
        child.agent_at_exit = true;
        child.status = "failed".into();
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
        assert!(forest.has_pending_child_failure("tb1"));

        let revived = snap.terminals.get_mut("t-sub-1").unwrap();
        revived.term_state = "live".into();
        revived.exit_code = None;
        revived.status = "working".into();
        forest.rebuild(&snap, &threads, &BTreeMap::new(), &BTreeMap::new(), 2_000);

        assert!(!forest.has_pending_child_failure("tb1"));
        let v = forest.project_thread("tb1", &threads["tb1"], &json!({}), 2_000);
        assert!(v.recent_failed_children.is_empty());
        assert_eq!(v.children.failed, 0);
        assert_eq!(v.children.working, 1);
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
                agent_at_exit: true,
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
        let pending = forest.project_thread("tb1", &threads["tb1"], &json!({}), 1_000);
        let sub_item = &pending.recent_failed_children[0];
        assert!(!sub_item.is_cross_project);
        assert!(!sub_item.is_cross_worktree);
        assert_eq!(pending.children.failed, 1);
        assert!(forest.child_signals_for_tab("tb1").child_failed);

        assert!(forest.clear_recent_failed("tb1"));
        forest.rebuild(&snap, &threads, &BTreeMap::new(), &git_cache, 2_000);
        let view = forest.project_thread("tb1", &threads["tb1"], &json!({}), 2_000);
        assert!(!forest.child_signals_for_tab("tb1").child_failed);
        assert!(view.recent_failed_children.is_empty());
        assert_eq!(view.children.failed, 0);
        assert!(view
            .children
            .items
            .iter()
            .all(|child| child.term_state != "finished"));
        let wt_item = view
            .children
            .items
            .iter()
            .find(|c| c.address == "t-wt")
            .unwrap();
        assert!(!wt_item.is_cross_project);
        assert!(wt_item.is_cross_worktree);
        assert_eq!(wt_item.branch.as_deref(), Some("feat/wt"));

        snap.terminals.remove("t-subdir-fail");
        forest.rebuild(&snap, &threads, &BTreeMap::new(), &git_cache, 3_000);
        assert!(!forest.child_signals_for_tab("tb1").child_failed);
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

    #[test]
    fn detached_parent_follows_the_lead_pane_reattach_moves() {
        let mut snap = mk_snap();
        snap.spaces[0].tabs.push(CoreTab {
            id: "tb2".into(),
            space_id: "sp1".into(),
            index: 2,
            name: "Other".into(),
            ..Default::default()
        });
        snap.spaces[0].tabs.push(CoreTab {
            id: "tb3".into(),
            space_id: "sp1".into(),
            index: 3,
            name: "Promoted".into(),
            ..Default::default()
        });
        for (pane, tab, term, parent) in [
            ("p2", "tb2", "t-lead2", None),
            ("p3", "tb3", "t-a", Some("t-lead")),
            ("p4", "tb3", "t-b", Some("t-lead2")),
        ] {
            snap.panes.push(CorePane {
                pane: pane.into(),
                tab: tab.into(),
                space: "sp1".into(),
                terminal: Some(term.into()),
                cwd: "/tmp/repo".into(),
                ..Default::default()
            });
            snap.terminals.insert(
                term.into(),
                CoreTerminal {
                    address: term.into(),
                    parent: parent.map(Into::into),
                    status: "idle".into(),
                    term_state: "live".into(),
                    cwd: "/tmp/repo".into(),
                    program: "codex".into(),
                    ..Default::default()
                },
            );
        }
        let mut forest = LiveTerminalForest::default();
        forest.rebuild(
            &snap,
            &BTreeMap::new(),
            &BTreeMap::new(),
            &BTreeMap::new(),
            1_000,
        );
        assert_eq!(
            forest.detached_from_tab.get("tb3"),
            Some(&("tb1".to_string(), "t-a".to_string())),
            "a later pane's child of tb2 must not replace the lead pane's parent"
        );
        assert_eq!(
            detached_parent_tab_in_snapshot(&snap, "tb3", "t-a").as_deref(),
            Some("tb1")
        );
    }

    #[test]
    fn child_display_name_preserves_explicit_name_matching_cwd_leaf() {
        let mut term = CoreTerminal {
            address: "t-sub-wt".into(),
            name: "issue-173".into(),
            title: "issue-173".into(),
            agent: "agy".into(),
            program: "python3".into(),
            cwd: "/work/repo/.worktrees/issue-173".into(),
            ..Default::default()
        };
        assert_eq!(child_display_name(&term, "agy"), "issue-173");

        term.name = String::new();
        term.labels.insert("name".into(), "issue-231".into());
        term.cwd = "/work/repo/.worktrees/issue-231".into();
        term.title = "issue-231".into();
        assert_eq!(child_display_name(&term, "agy"), "issue-231");
    }

    #[test]
    fn shelved_child_snapshot_suppresses_preexisting_attention_until_resolved() {
        let mut snap = mk_snap();
        snap.terminals.remove("t-sub-2");
        snap.terminals.get_mut("t-sub-1").unwrap().status = "awaiting_input".into();
        let threads = BTreeMap::new();
        let projects = BTreeMap::new();
        let git_cache = BTreeMap::new();

        let mut forest = LiveTerminalForest::default();
        forest.rebuild(&snap, &threads, &projects, &git_cache, 1_000);
        forest.record_settled_children("tb1");

        // Pre-existing awaiting_input child stays suppressed right after settle/snooze.
        let sig1 = forest.child_signals_for_tab("tb1");
        assert!(sig1.has_active_children);
        assert!(!sig1.has_attention_children);
        assert!(!sig1.has_new_unsettled_child);

        // Once the child resumes working, rebuild ratchets the snapshot down to "working".
        snap.terminals.get_mut("t-sub-1").unwrap().status = "working".into();
        forest.rebuild(&snap, &threads, &projects, &git_cache, 2_000);
        let sig2 = forest.child_signals_for_tab("tb1");
        assert!(sig2.has_active_children);
        assert!(!sig2.has_attention_children);
        assert!(!sig2.has_new_unsettled_child);

        // Escalating back to awaiting_input is a new alert and triggers has_attention_children.
        snap.terminals.get_mut("t-sub-1").unwrap().status = "awaiting_input".into();
        forest.rebuild(&snap, &threads, &projects, &git_cache, 3_000);
        let sig3 = forest.child_signals_for_tab("tb1");
        assert!(sig3.has_attention_children);

        // Re-recording suppresses the current awaiting_input child again, while a brand-new child triggers.
        forest.record_settled_children("tb1");
        assert!(!forest.child_signals_for_tab("tb1").has_attention_children);
        snap.terminals.insert(
            "t-sub-3".into(),
            CoreTerminal {
                address: "t-sub-3".into(),
                parent: Some("t-lead".into()),
                name: "Verifier".into(),
                status: "pending_approval".into(),
                term_state: "live".into(),
                cwd: "/tmp/repo".into(),
                program: "claude".into(),
                created_ms: Some(400),
                ..Default::default()
            },
        );
        forest.rebuild(&snap, &threads, &projects, &git_cache, 4_000);
        let sig4 = forest.child_signals_for_tab("tb1");
        assert!(sig4.has_attention_children);
        assert!(sig4.has_new_unsettled_child);
    }

    #[test]
    fn rebuild_preserves_imported_shelved_baseline_until_doc_loads() {
        let mut snap = mk_snap();
        snap.terminals.remove("t-sub-2");
        snap.terminals.get_mut("t-sub-1").unwrap().status = "awaiting_input".into();
        let threads = BTreeMap::new();
        let projects = BTreeMap::new();
        let git_cache = BTreeMap::new();

        let mut forest = LiveTerminalForest::default();
        let mut initial_baselines = HashMap::new();
        initial_baselines.insert(
            "tb1".to_string(),
            HashMap::from([("t-sub-1".to_string(), "awaiting_input".to_string())]),
        );
        forest.import_settled_children(initial_baselines);

        // Startup window 1: terminal subscription is connected, but document is not loaded yet.
        let mut unloaded_snap = CoreSnapshot {
            connected: true,
            doc_loaded: false,
            doc_version: None,
            terminals_loaded: false,
            ..Default::default()
        };
        forest.rebuild(&unloaded_snap, &threads, &projects, &git_cache, 1_000);
        assert_eq!(
            forest
                .settled_children_for_tab("tb1")
                .and_then(|m| m.get("t-sub-1")),
            Some(&"awaiting_input".to_string()),
            "baseline must survive connected startup rebuilds before doc_loaded=true"
        );

        // Startup window 2: doc_loaded=true with doc_version=Some(0) still has no usable doc.
        unloaded_snap.doc_loaded = true;
        unloaded_snap.doc_version = Some(0);
        forest.rebuild(&unloaded_snap, &threads, &projects, &git_cache, 1_500);
        assert_eq!(
            forest
                .settled_children_for_tab("tb1")
                .and_then(|m| m.get("t-sub-1")),
            Some(&"awaiting_input".to_string()),
            "baseline must survive doc_version=0 startup rebuilds"
        );

        // Startup window 3: doc_loaded=true & doc_version=1, but terminal.list failed so terminals_loaded=false.
        unloaded_snap.spaces = snap.spaces.clone();
        unloaded_snap.panes = snap.panes.clone();
        unloaded_snap.doc_version = Some(1);
        unloaded_snap.terminals_loaded = false;
        forest.rebuild(&unloaded_snap, &threads, &projects, &git_cache, 1_800);
        assert_eq!(
            forest
                .settled_children_for_tab("tb1")
                .and_then(|m| m.get("t-sub-1")),
            Some(&"awaiting_input".to_string()),
            "baseline must survive doc_loaded=true rebuilds while terminals_loaded=false"
        );

        // Document arrives with version >= 1: existing awaiting_input child stays suppressed.
        forest.rebuild(&snap, &threads, &projects, &git_cache, 2_000);
        assert!(
            !forest.child_signals_for_tab("tb1").has_attention_children,
            "unchanged blocked child must stay suppressed once doc loads"
        );

        // Child resumes working -> awaiting_input again: triggers new escalation.
        snap.terminals.get_mut("t-sub-1").unwrap().status = "working".into();
        forest.rebuild(&snap, &threads, &projects, &git_cache, 3_000);
        snap.terminals.get_mut("t-sub-1").unwrap().status = "awaiting_input".into();
        forest.rebuild(&snap, &threads, &projects, &git_cache, 4_000);
        assert!(forest.child_signals_for_tab("tb1").has_attention_children);
    }
}
