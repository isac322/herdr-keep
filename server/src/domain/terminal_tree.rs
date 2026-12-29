use crate::core_client::{CorePane, CoreSnapshot, CoreTerminal};
use crate::domain::path::{canonical_folder_key, normalize_folder};
use crate::domain::project::canonical_project_identity;
use crate::domain::session::{
    ActivityState, BlockedKind, LiveRuntime, PaneObservation, SessionAggregate, activity_severity,
};
use crate::protocol::domain::{
    ChildAgentView, ChildrenRollup, GitInfoRecord, ProjectRecord, SessionView, TrackedPr,
};
use crate::workers::reconciler::{detect_terminal_agent_kind, normalize_pane_status};
use crate::workers::sessions::clean_harness_title_lexical;
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};

const MAX_PARENT_DEPTH: usize = 32;

#[derive(Clone, Debug, Default)]
pub struct ChildTickSignals {
    pub has_active_children: bool,
    pub has_working_children: bool,
    pub has_attention_children: bool,
    pub has_new_unsettled_child: bool,
    pub child_failed: bool,
    pub active_child_addrs: Vec<String>,
    pub ratcheted_baseline: Option<BTreeMap<String, String>>,
}

#[derive(Default, Clone, Debug)]
pub struct LiveTerminalForest {
    panes_by_tab: HashMap<String, Vec<PaneObservation>>,
    children_by_tab: HashMap<String, Vec<ChildAgentView>>,
    tab_by_terminal: HashMap<String, String>,
    recent_failed_by_tab: HashMap<String, BTreeMap<String, ChildAgentView>>,
    // The bool distinguishes an ended failure from a live OSC error at the same address.
    acknowledged_failed_children: HashMap<String, HashMap<String, bool>>,
    detached_from_tab: HashMap<String, (String, String)>,
    live_epoch: u64,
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

fn pane_observation_from_core(
    pane: &CorePane,
    term: Option<&CoreTerminal>,
    now_ms: i64,
) -> PaneObservation {
    let norm = normalize_pane_status(Some(pane), term);
    let status_kind = term.map(|t| t.status_kind.trim()).filter(|s| !s.is_empty());
    let status_msg = term.and_then(|t| t.status_msg.as_deref());
    let status_progress = term.and_then(|t| t.status_progress);
    let working_since = term.and_then(|t| t.working_since).unwrap_or(now_ms);
    let since_ms = term.and_then(|t| t.working_since.or(t.status_since));

    let mut activity = ActivityState::from_wire(
        &norm,
        status_kind,
        status_msg,
        status_progress,
        Some(working_since),
        now_ms,
    );
    if let ActivityState::Failed {
        ref mut exit_code, ..
    } = activity
    {
        *exit_code = term.and_then(|t| t.exit_code);
    } else if let ActivityState::Blocked { ref mut kind, .. } = activity
        && let Some(sk) = status_kind
    {
        *kind = BlockedKind::from_status_kind(Some(sk), &norm);
    }

    let agent_kind = term
        .map(|t| detect_terminal_agent_kind(t, Some(pane)))
        .filter(|s| !s.is_empty());
    let is_bare_shell = agent_kind.as_deref().is_none_or(|a| a == "shell");

    PaneObservation {
        pane_id: pane.pane.clone(),
        terminal: pane.terminal.clone(),
        activity,
        since_ms,
        turn: term.map(|t| t.turn).unwrap_or(0),
        agent: agent_kind,
        is_bare_shell,
    }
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
        if let Some(tab_lbl) = term.labels.get("herdr.tab")
            && live_tab_space.contains_key(tab_lbl)
        {
            return Some((tab_lbl.clone(), depth));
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

/// The `(parent tab, terminal)` of a pane whose terminal is a child of a thread in another tab.
fn detached_child_of_pane(
    pane: &CorePane,
    snap: &CoreSnapshot,
    pane_by_term: &HashMap<String, &CorePane>,
    live_tab_space: &HashMap<String, (String, String)>,
) -> Option<(String, String)> {
    let tid = pane.terminal.as_ref()?;
    let parent_addr = snap.terminals.get(tid)?.parent.as_deref()?;
    let (root_tab, _) = resolve_root_tab_static(parent_addr, snap, pane_by_term, live_tab_space)?;
    (root_tab != pane.tab).then(|| (root_tab, tid.clone()))
}

/// The detached child `tab_id` shows, as `(parent tab, terminal)`. It can be any pane of a split
/// tab. With several, the first in layout order, like `LiveTerminalForest::rebuild` reports.
pub fn detached_child_in_snapshot(snap: &CoreSnapshot, tab_id: &str) -> Option<(String, String)> {
    let (live_tab_space, pane_by_term) = collect_snapshot_maps(snap);
    snap.panes
        .iter()
        .filter(|p| p.tab == tab_id)
        .find_map(|p| detached_child_of_pane(p, snap, &pane_by_term, &live_tab_space))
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
            && root_tab == tab_id
        {
            out.push(term.address.clone());
        }
    }
    out
}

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

pub(crate) fn has_live_descendants_in_snapshot(snap: &CoreSnapshot, tab_id: &str) -> bool {
    let mut found = false;
    for_each_live_descendant(snap, |_, root_tab| {
        found = root_tab == tab_id;
        !found
    });
    found
}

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

/// The core id of a machine that an address names, by its name or by the id itself.
fn machine_core_id(machines: &[Value], prefix: &str) -> Option<String> {
    let field = |machine: &Value, key: &str| {
        machine
            .get(key)
            .and_then(Value::as_str)
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    };
    machines
        .iter()
        .find(|m| {
            field(m, "name").as_deref() == Some(prefix) || field(m, "id").as_deref() == Some(prefix)
        })
        .and_then(|m| field(m, "id"))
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
    /// Daemon code calls `SessionCoordinator::rebuild_live_forest`, which orders the inputs with the epoch.
    pub fn rebuild(
        &mut self,
        snap: &CoreSnapshot,
        sessions: &BTreeMap<String, SessionAggregate>,
        projects: &BTreeMap<String, ProjectRecord>,
        git_cache: &BTreeMap<String, GitInfoRecord>,
        now_ms: i64,
    ) {
        self.panes_by_tab.clear();
        self.children_by_tab.clear();
        self.tab_by_terminal.clear();
        self.detached_from_tab.clear();
        // Clients compare epochs across daemon restarts, so the count starts from the clock.
        self.live_epoch = self.live_epoch.saturating_add(1).max(now_ms.max(0) as u64);

        let mut live_tab_space: HashMap<String, (String, String)> = HashMap::new();
        for sp in &snap.spaces {
            if sp.machine.is_some() {
                continue;
            }
            for tab in &sp.tabs {
                live_tab_space.insert(tab.id.clone(), (sp.id.clone(), sp.folder.clone()));
            }
        }

        let mut pane_by_term: HashMap<String, &CorePane> = HashMap::new();
        let mut parent_tab_lead_cwd: HashMap<String, String> = HashMap::new();
        for p in &snap.panes {
            let term_opt = p.terminal.as_ref().and_then(|tid| snap.terminals.get(tid));
            self.panes_by_tab
                .entry(p.tab.clone())
                .or_default()
                .push(pane_observation_from_core(p, term_opt, now_ms));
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

        for p in &snap.panes {
            if !self.detached_from_tab.contains_key(&p.tab)
                && let Some(detached) =
                    detached_child_of_pane(p, snap, &pane_by_term, &live_tab_space)
            {
                self.detached_from_tab.insert(p.tab.clone(), detached);
            }
        }

        let mut proj_index: Option<ProjectLookupIndex> = None;

        for term in snap.terminals.values() {
            if pane_by_term.contains_key(&term.address) {
                continue;
            }
            let Some(ref parent_addr) = term.parent else {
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
                    sessions
                        .get(&root_tab_id)
                        .and_then(|s| s.snapshot())
                        .map(|sn| sn.cwd.as_str())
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
            // Core qualifies the address of a terminal on another machine. Its folder is not on
            // this disk, so the local git cache, projects and symlinks say nothing about it.
            let remote_machine = term.address.split_once('/').map(|(machine, _)| machine);
            let is_remote = remote_machine.is_some();
            let child_common = (!is_remote)
                .then(|| resolve_git_common_dir(&child_cwd, git_cache))
                .flatten();

            let parent_cwd_canon = canonical_folder_key(parent_cwd);
            let child_cwd_canon = if is_remote {
                Some(normalize_folder(&child_cwd)).filter(|folder| !folder.is_empty())
            } else {
                canonical_folder_key(&child_cwd)
            };
            let child_proj_id = child_cwd_canon
                .as_ref()
                .map(|folder| format!("local::{folder}"));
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
            let branch = (!is_remote)
                .then(|| resolve_git_branch(&child_cwd, git_cache))
                .flatten()
                .or_else(|| term.labels.get("git.branch").cloned());
            let project_name = if is_remote {
                leaf_name(&child_cwd)
            } else if child_cwd.is_empty() {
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
                machine: remote_machine.map(str::to_string),
                core_id: remote_machine.and_then(|name| machine_core_id(&snap.machines, name)),
                status,
                status_kind: (!term.status_kind.is_empty()).then(|| term.status_kind.clone()),
                status_msg: term.status_msg.clone(),
                status_progress: term.status_progress,
                term_state: term.term_state.clone(),
                exit_code: term.exit_code,
                reason: term.reason.clone(),
                working_since: term.working_since,
                changed_at: term.status_since,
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
                activity_severity(&b.status)
                    .cmp(&activity_severity(&a.status))
                    .then_with(|| a.created_ms.cmp(&b.created_ms))
                    .then_with(|| a.address.cmp(&b.address))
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
        if changed {
            self.live_epoch = self.live_epoch.saturating_add(1);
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

    pub fn capture_active_child_baseline(&self, tab_id: &str) -> BTreeMap<String, String> {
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
                    .map(|c| (c.address.clone(), c.status.clone()))
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn remove_tab_state(&mut self, tab_id: &str) {
        self.panes_by_tab.remove(tab_id);
        self.recent_failed_by_tab.remove(tab_id);
        self.acknowledged_failed_children.remove(tab_id);
        self.children_by_tab.remove(tab_id);
        self.detached_from_tab.remove(tab_id);
        self.live_epoch = self.live_epoch.saturating_add(1);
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

    pub fn child_signals_for_tab(
        &self,
        tab_id: &str,
        baseline: Option<&BTreeMap<String, String>>,
        snap_ready: bool,
    ) -> ChildTickSignals {
        let mut sig = ChildTickSignals {
            child_failed: self.has_pending_child_failure(tab_id),
            ..Default::default()
        };
        let Some(items) = self.children_by_tab.get(tab_id) else {
            if snap_ready && baseline.is_some_and(|b| !b.is_empty()) {
                sig.ratcheted_baseline = Some(BTreeMap::new());
            }
            return sig;
        };
        for c in items {
            let active = matches!(
                c.status.as_str(),
                "working" | "pending_approval" | "awaiting_input"
            );
            if active {
                sig.has_active_children = true;
                sig.active_child_addrs.push(c.address.clone());
                if c.status == "working" {
                    sig.has_working_children = true;
                }
                if let Some(snap_map) = baseline
                    && !snap_map.contains_key(&c.address)
                {
                    sig.has_new_unsettled_child = true;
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
        if snap_ready && let Some(orig) = baseline {
            let mut ratcheted = orig.clone();
            ratcheted.retain(|addr, prev_status| {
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
            if &ratcheted != orig {
                sig.ratcheted_baseline = Some(ratcheted);
            }
        }
        sig
    }

    pub fn live_runtime_for_tab(&self, tab_id: &str) -> LiveRuntime {
        let panes = self.panes_by_tab.get(tab_id).cloned().unwrap_or_default();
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
        LiveRuntime::from_panes_and_children(
            panes,
            rollup,
            recent_failed,
            self.has_pending_child_failure(tab_id),
            self.detached_from_tab.get(tab_id).cloned(),
            self.live_epoch,
        )
    }

    pub fn project_session(
        &self,
        session: &SessionAggregate,
        tracked_prs: Option<Vec<TrackedPr>>,
        now_ms: i64,
    ) -> SessionView {
        let rt = self.live_runtime_for_tab(session.id());
        session.project(&rt, tracked_prs, now_ms)
    }

    pub fn build_all_views(
        &self,
        sessions: &BTreeMap<String, SessionAggregate>,
        tracked_prs_by_tab: Option<&BTreeMap<String, Vec<TrackedPr>>>,
        now_ms: i64,
    ) -> BTreeMap<String, SessionView> {
        let mut out = BTreeMap::new();
        for (tid, agg) in sessions {
            let prs = tracked_prs_by_tab.map(|m| m.get(tid).cloned().unwrap_or_default());
            out.insert(tid.clone(), self.project_session(agg, prs, now_ms));
        }
        out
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
            && activity_severity(&c.status) > activity_severity(&rollup.highest_status)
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
        if activity_severity(&rf.status) > activity_severity(&rollup.highest_status) {
            rollup.highest_status = rf.status.clone();
            rollup.highest_status_kind = rf.status_kind.clone();
            rollup.highest_status_msg = rf.status_msg.clone();
        }
    }
    rollup.has_active = rollup.working > 0 || rollup.attention > 0;
    rollup
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core_client::CoreTab;
    use crate::domain::session::{ActivityState, Dormancy, Shelf, WakeSignal};
    use crate::protocol::domain::WakeOrigin;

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
                        cwd: "/tmp/repo".into(),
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
                        name: "Deep Check".into(),
                        status: "pending_approval".into(),
                        status_msg: Some("Allow rm?".into()),
                        term_state: "live".into(),
                        cwd: "/tmp/other".into(),
                        program: "claude".into(),
                        created_ms: Some(200),
                        ..Default::default()
                    },
                ),
            ]),
            ..Default::default()
        }
    }

    #[test]
    fn resolves_subagent_tree_and_guards() {
        let mut forest = LiveTerminalForest::default();
        let agg = SessionAggregate::new_default("tb1", 100);
        let sessions = BTreeMap::from([("tb1".into(), agg.clone())]);
        let projects = BTreeMap::from([(
            "local::/tmp/repo".into(),
            ProjectRecord {
                key: "local::/tmp/repo".into(),
                folder: "/tmp/repo".into(),
                machine: None,
                name: "repo".into(),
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
        )]);
        forest.rebuild(&mk_snap(), &sessions, &projects, &BTreeMap::new(), 500);
        let view = forest.project_session(&agg, None, 500);
        assert_eq!(view.children.total, 2);
        assert_eq!(view.children.working, 1);
        assert_eq!(view.children.attention, 1);
        assert_eq!(view.effective_activity, "pending_approval");
        let attn = view.primary_attention.expect("child attention");
        assert_eq!(attn.kind, "pending_approval");
        assert_eq!(attn.source, "child");
        assert!(!view.guards.can_archive);
        assert!(view.guards.settle_needs_cascade_confirm);
    }

    #[test]
    fn child_on_another_machine_names_that_machine_and_skips_local_git_and_projects() {
        let mut snap = mk_snap();
        snap.core_name = Some("this-host".into());
        snap.machines = vec![serde_json::json!({ "id": "core-dev", "name": "devbox" })];
        for (address, cwd) in [
            ("devbox/t7", "/srv/x"),
            ("core-dev/t8", "/srv/x"),
            ("other/t9", "/srv/x"),
            ("t-here", "/srv/x"),
        ] {
            snap.terminals.insert(
                address.into(),
                CoreTerminal {
                    address: address.into(),
                    parent: Some("t-lead".into()),
                    term_state: "live".into(),
                    cwd: cwd.into(),
                    program: "claude".into(),
                    ..Default::default()
                },
            );
        }
        let git_cache = BTreeMap::from([(
            "local::/srv/x".into(),
            GitInfoRecord {
                is_git: true,
                root: "/srv/x".into(),
                branch: Some("local-branch".into()),
                ..Default::default()
            },
        )]);
        let project: ProjectRecord = serde_json::from_value(serde_json::json!({
            "key": "local::/srv/x", "folder": "/srv/x", "name": "Local project",
            "createdAt": 0, "updatedAt": 0
        }))
        .expect("project");
        let projects = BTreeMap::from([(project.key.clone(), project)]);
        let agg = SessionAggregate::new_default("tb1", 100);
        let sessions = BTreeMap::from([("tb1".into(), agg.clone())]);
        let mut forest = LiveTerminalForest::default();
        forest.rebuild(&snap, &sessions, &projects, &git_cache, 500);
        let view = forest.project_session(&agg, None, 500);
        let facts = |address: &str| {
            let c = view
                .children
                .items
                .iter()
                .find(|c| c.address == address)
                .expect("child");
            (
                c.machine.as_deref(),
                c.core_id.as_deref(),
                c.branch.as_deref(),
                c.project_name.as_deref(),
            )
        };
        assert_eq!(
            facts("devbox/t7"),
            (Some("devbox"), Some("core-dev"), None, Some("x"))
        );
        assert_eq!(
            facts("core-dev/t8"),
            (Some("core-dev"), Some("core-dev"), None, Some("x"))
        );
        assert_eq!(facts("other/t9"), (Some("other"), None, None, Some("x")));
        assert_eq!(
            facts("t-here"),
            (None, None, Some("local-branch"), Some("Local project"))
        );
    }

    #[test]
    fn waiting_time_starts_with_the_status_and_never_moves_with_the_clock() {
        let agg = SessionAggregate::new_default("tb1", 100);
        let sessions = BTreeMap::from([("tb1".into(), agg.clone())]);
        let since = |snap: &CoreSnapshot, now: i64| {
            let mut forest = LiveTerminalForest::default();
            forest.rebuild(snap, &sessions, &BTreeMap::new(), &BTreeMap::new(), now);
            let attention = forest.project_session(&agg, None, now).primary_attention;
            let attention = attention.expect("attention");
            (attention.source, attention.since_ms)
        };
        let wait = |snap: &mut CoreSnapshot, addr: &str, status_ms: serde_json::Value| {
            let parent = snap.terminals[addr].parent.clone();
            let term = crate::core_client::parse_terminal(&serde_json::json!({
                "address": addr, "parent": parent, "state": "live", "cwd": "/tmp/repo",
                "foreground": { "name": "claude", "argv": ["claude"] },
                "status": { "app": "claude", "state": "blocked", "kind": "permission" },
                "status_ms": status_ms,
            }));
            snap.terminals
                .insert(addr.into(), term.expect("parse terminal"));
        };

        let mut snap = mk_snap();
        wait(&mut snap, "t-sub-2", 300.into());
        assert_eq!(since(&snap, 5_000), ("child".into(), Some(300)));

        snap.terminals.remove("t-sub-1");
        snap.terminals.remove("t-sub-2");
        wait(&mut snap, "t-lead", 200.into());
        assert_eq!(since(&snap, 5_000), ("self".into(), Some(200)));
        assert_eq!(since(&snap, 65_000), ("self".into(), Some(200)));

        wait(&mut snap, "t-lead", serde_json::Value::Null);
        assert_eq!(since(&snap, 5_000), ("self".into(), None));
    }

    #[test]
    fn idle_pane_time_does_not_backdate_work_in_another_pane() {
        let mut snap = mk_snap();
        snap.panes.push(CorePane {
            pane: "p2".into(),
            tab: "tb1".into(),
            space: "sp1".into(),
            terminal: Some("t-idle".into()),
            cwd: "/tmp/repo".into(),
            ..Default::default()
        });
        let lead = snap.terminals.get_mut("t-lead").unwrap();
        lead.status = "working".into();
        lead.working_since = Some(400);
        snap.terminals.insert(
            "t-idle".into(),
            CoreTerminal {
                address: "t-idle".into(),
                status: "idle".into(),
                status_since: Some(100),
                term_state: "live".into(),
                program: "claude".into(),
                ..Default::default()
            },
        );
        let agg = SessionAggregate::new_default("tb1", 50);
        let sessions = BTreeMap::from([("tb1".into(), agg.clone())]);
        let mut forest = LiveTerminalForest::default();
        forest.rebuild(&snap, &sessions, &BTreeMap::new(), &BTreeMap::new(), 500);
        assert_eq!(
            forest.project_session(&agg, None, 500).working_since,
            Some(400)
        );
    }

    #[test]
    fn live_epoch_keeps_rising_across_a_daemon_restart() {
        let epoch_after = |forest: &mut LiveTerminalForest, now_ms| {
            let empty = (BTreeMap::new(), BTreeMap::new(), BTreeMap::new());
            forest.rebuild(&mk_snap(), &empty.0, &empty.1, &empty.2, now_ms);
            forest.live_runtime_for_tab("tb1").live_epoch
        };
        let mut before = LiveTerminalForest::default();
        let first = epoch_after(&mut before, 1_800_000_000_000);
        // The clock can stand still or step back while the daemon runs.
        let second = epoch_after(&mut before, 1_799_999_999_000);
        assert!(second > first);
        let mut restarted = LiveTerminalForest::default();
        assert!(epoch_after(&mut restarted, 1_800_000_001_000) > second);
    }

    #[test]
    fn multipane_working_and_failed_uses_unified_severity_and_preserves_working() {
        let mut snap = mk_snap();
        snap.panes.push(CorePane {
            pane: "p2".into(),
            tab: "tb1".into(),
            space: "sp1".into(),
            terminal: Some("t-fail".into()),
            cwd: "/tmp/repo".into(),
            ..Default::default()
        });
        snap.terminals.get_mut("t-lead").unwrap().status = "working".into();
        snap.terminals.get_mut("t-lead").unwrap().working_since = Some(100);
        snap.terminals.insert(
            "t-fail".into(),
            CoreTerminal {
                address: "t-fail".into(),
                status: "failed".into(),
                term_state: "finished".into(),
                exit_code: Some(1),
                cwd: "/tmp/repo".into(),
                program: "claude".into(),
                ..Default::default()
            },
        );
        snap.terminals.remove("t-sub-1");
        snap.terminals.remove("t-sub-2");

        let mut forest = LiveTerminalForest::default();
        let agg = SessionAggregate::new_default("tb1", 100);
        let sessions = BTreeMap::from([("tb1".into(), agg.clone())]);
        forest.rebuild(&snap, &sessions, &BTreeMap::new(), &BTreeMap::new(), 500);
        let view = forest.project_session(&agg, None, 500);
        assert_eq!(view.own_activity, "failed");
        assert_eq!(view.effective_activity, "failed");
        assert!(view.is_working_effective);
        assert!(view.has_busy_pane);
        assert!(!view.guards.can_archive);
        assert!(!view.guards.can_auto_unload);
        assert_eq!(
            view.primary_attention.as_ref().map(|a| a.kind.as_str()),
            Some("failed")
        );
    }

    #[test]
    fn timer_expired_woke_masked_by_blocked_and_unread_not_elevated() {
        let agg = SessionAggregate::new_default("tb1", 100)
            .with_wake_for_test(Some(WakeSignal {
                seq: 1,
                origin: WakeOrigin::TimerExpired {
                    snoozed_at: 10,
                    until_ms: 50,
                },
                woke_at_ms: 50,
                awaiting_restore_settle: false,
                restore_grace_until_ms: None,
            }))
            .with_unread_for_test(true, 0, 1);

        let forest = LiveTerminalForest::default();
        // Idle + TimerExpired => woke
        let v_woke = forest.project_session(&agg, None, 200);
        assert_eq!(
            v_woke.primary_attention.as_ref().map(|a| a.kind.as_str()),
            Some("woke")
        );

        // Working masks woke
        let v_work = forest.project_session(
            &agg.clone().with_activity_for_test(ActivityState::Working {
                since_ms: 150,
                progress: None,
                msg: None,
            }),
            None,
            200,
        );
        assert!(v_work.primary_attention.is_none());

        // Dormant Settled has no attention
        let v_settled = forest.project_session(
            &SessionAggregate::new_default("tb2", 100)
                .with_shelf_for_test(Shelf::Settled {
                    settled_at: 100,
                    reason: "manual".into(),
                    anchor: None,
                    child_baseline: BTreeMap::new(),
                })
                .with_dormancy_for_test(Dormancy::Dormant { unloaded_at: 110 }),
            None,
            200,
        );
        assert!(v_settled.primary_attention.is_none());
        assert_eq!(v_settled.residency, "unloaded");
    }
}
