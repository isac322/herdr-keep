use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

use crate::domain::path::canonical_folder_key;

pub fn normalize_doc_tab_id(tab_id: &str) -> String {
    let trimmed = tab_id.trim();
    if let Some((_, rest)) = trimmed.rsplit_once('/') {
        rest.to_string()
    } else {
        trimmed.to_string()
    }
}

pub fn is_local_doc_space(sp: &Value) -> bool {
    sp.get("machine")
        .map(|v| {
            v.is_null()
                || v.as_str().is_some_and(|s| {
                    let t = s.trim();
                    t.is_empty() || t == "local"
                })
        })
        .unwrap_or(true)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DocLeafInfo {
    pub pane_id: String,
    pub terminal: Option<String>,
    pub has_non_terminal_content: bool,
    pub is_adopt_leaf: bool,
}

pub fn collect_doc_leaves(node: &Value, out: &mut Vec<DocLeafInfo>) {
    let Some(obj) = node.as_object() else {
        return;
    };
    let node_type = obj.get("type").and_then(|v| v.as_str()).unwrap_or("");
    let is_leaf = node_type == "block"
        || obj.contains_key("content")
        || obj.contains_key("terminal")
        || obj.contains_key("mod");
    if is_leaf {
        let pane_id = obj
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let content = obj.get("content").and_then(|v| v.as_object());
        let terminal = content
            .and_then(|c| c.get("terminal"))
            .or_else(|| obj.get("terminal"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let has_non_terminal_content = content
            .map(|c| c.keys().any(|k| k != "terminal"))
            .unwrap_or(false)
            || obj.contains_key("mod");
        let is_adopt_leaf = terminal
            .as_deref()
            .is_some_and(|t| pane_id == format!("adopt:p:{t}"));
        out.push(DocLeafInfo {
            pane_id,
            terminal,
            has_non_terminal_content,
            is_adopt_leaf,
        });
    }
    if let Some(children) = obj.get("children").and_then(|v| v.as_array()) {
        for c in children {
            collect_doc_leaves(c, out);
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PaneRemoval {
    NotFound,
    /// Other panes remain in the tab.
    Removed,
    /// The tab shows nothing else, so the caller has to remove the tab itself.
    LastPane,
}

/// Removes the pane that shows `terminal` from a tab and leaves its other panes in place.
pub fn remove_terminal_from_tab(tab: &mut Value, terminal: &str) -> PaneRemoval {
    let mut leaves = Vec::new();
    let Some(root) = tab.get_mut("root") else {
        return PaneRemoval::NotFound;
    };
    collect_doc_leaves(root, &mut leaves);
    let is_removed = |l: &DocLeafInfo| l.terminal.as_deref() == Some(terminal);
    if !leaves.iter().any(is_removed) {
        return PaneRemoval::NotFound;
    }
    let Some(heir) = leaves.iter().find(|l| !is_removed(l)) else {
        return PaneRemoval::LastPane;
    };
    remove_terminal_leaf(root, terminal);
    for key in ["focused_pane", "focusedPane"] {
        let was_focused = tab.get(key).and_then(|v| v.as_str()).is_some_and(|f| {
            leaves
                .iter()
                .filter(|l| is_removed(l))
                .any(|l| l.pane_id == f)
        });
        if was_focused {
            tab[key] = json!(heir.pane_id);
        }
    }
    PaneRemoval::Removed
}

/// Edits the tree like herdr-app does when it closes a pane: the neighbour takes over the freed
/// weight, and a nested split left with one child gives its place and size to that child. The
/// root split stays even with one child, which is how herdr-app stores a tab with one pane.
fn remove_terminal_leaf(split: &mut Value, terminal: &str) {
    let Some(children) = split.get_mut("children").and_then(|v| v.as_array_mut()) else {
        return;
    };
    let mut idx = 0;
    while idx < children.len() {
        let child = &mut children[idx];
        let mut gone = child
            .pointer("/content/terminal")
            .or_else(|| child.get("terminal"))
            .and_then(|v| v.as_str())
            == Some(terminal);
        if !gone && child.get("children").is_some() {
            remove_terminal_leaf(child, terminal);
            let size = child.get("size").cloned();
            if let Some(nested) = child.get_mut("children").and_then(|v| v.as_array_mut()) {
                gone = nested.is_empty();
                if nested.len() == 1 {
                    let mut only = nested.remove(0);
                    if let Some(obj) = only.as_object_mut() {
                        match size {
                            Some(size) => obj.insert("size".into(), size),
                            None => obj.remove("size"),
                        };
                    }
                    *child = only;
                }
            }
        }
        if !gone {
            idx += 1;
            continue;
        }
        let freed = node_weight(&children.remove(idx));
        if let Some(neighbour) = children.get_mut(idx.saturating_sub(1))
            && let (Some(freed), Some(own)) = (freed, node_weight(neighbour))
        {
            neighbour["size"] = json!({ "weight": own + freed });
        }
    }
}

/// `None` for a node with a fixed pixel size.
fn node_weight(node: &Value) -> Option<f64> {
    match node.get("size") {
        None | Some(Value::Null) => Some(1.0),
        Some(size) => size.get("weight").and_then(|w| w.as_f64()),
    }
}

#[cfg(test)]
pub fn collect_raw_doc_terminals(val: &Value) -> BTreeSet<String> {
    let mut set = BTreeSet::new();
    let Some(spaces) = val.get("spaces").and_then(|v| v.as_array()) else {
        return set;
    };
    for sp in spaces {
        let Some(tabs) = sp.get("tabs").and_then(|v| v.as_array()) else {
            continue;
        };
        for tb in tabs {
            if let Some(root) = tb.get("root") {
                let mut leaves = Vec::new();
                collect_doc_leaves(root, &mut leaves);
                for l in leaves {
                    if let Some(t) = l.terminal {
                        set.insert(t);
                    }
                }
            }
        }
    }
    set
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SpaceOccurrence {
    pub space_idx: usize,
    pub space_id: String,
    pub is_local: bool,
    pub name: String,
    pub folder: String,
    pub branch: String,
    pub active: bool,
    pub tab_count: usize,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TabOccurrence {
    pub space_idx: usize,
    pub tab_idx: usize,
    pub space_id: String,
    pub is_local: bool,
    pub tab_id_raw: String,
    pub tab_id_bare: String,
    pub tab_name: String,
    pub active: bool,
    pub leaves: Vec<DocLeafInfo>,
    pub terminals: Vec<String>,
    /// Conservative adopt-stub predicate:
    /// 1. Local space
    /// 2. Exactly 1 leaf, terminal-bearing, no other leaf/mod/dormant/split
    /// 3. leaf.id == "adopt:p:<terminal>"
    /// 4. No independent user tab name or unrecognized meaningful metadata
    pub is_disposable_adopt_stub: bool,
}

impl TabOccurrence {
    pub fn has_non_adopt_terminal(&self, term: &str) -> bool {
        self.leaves
            .iter()
            .any(|l| l.terminal.as_deref() == Some(term) && !l.is_adopt_leaf)
    }

    pub fn adopt_stub_terminal(&self) -> Option<&str> {
        if self.is_disposable_adopt_stub {
            self.terminals.first().map(String::as_str)
        } else {
            None
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct DocAnalysis {
    pub spaces: Vec<SpaceOccurrence>,
    pub tabs: Vec<TabOccurrence>,
    pub duplicate_space_ids: BTreeSet<String>,
    pub mergeable_duplicate_space_ids: BTreeSet<String>,
    pub duplicate_tab_ids: BTreeSet<String>,
    pub duplicate_terminals: BTreeSet<String>,
    /// (space_idx, tab_idx) of proven redundant adopt stubs -> surviving (space_idx, tab_idx)
    pub redundant_adopt_stubs: BTreeMap<(usize, usize), (usize, usize)>,
    /// Ambiguous non-adopt collisions (never auto-deleted)
    pub unresolved_conflicts: Vec<String>,
}

impl DocAnalysis {
    pub fn needs_self_heal(&self) -> bool {
        !self.redundant_adopt_stubs.is_empty() || !self.mergeable_duplicate_space_ids.is_empty()
    }
}

fn duplicate_space_rank(sp: &Value, idx: usize) -> (u8, u8, usize, usize) {
    let has_name = !sp
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .is_empty() as u8;
    let has_branch = !sp
        .get("branch")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .is_empty() as u8;
    let tab_len = sp
        .get("tabs")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
        .unwrap_or(0);
    (has_name, has_branch, tab_len, usize::MAX - idx)
}

fn spaces_metadata_compatible(winner: &Value, candidate: &Value) -> bool {
    let w_name = winner
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let c_name = candidate
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if !w_name.is_empty() && !c_name.is_empty() && w_name != c_name {
        return false;
    }

    let w_branch = winner
        .get("branch")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let c_branch = candidate
        .get("branch")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if !w_branch.is_empty() && !c_branch.is_empty() && w_branch != c_branch {
        return false;
    }

    let w_folder = winner
        .get("folder")
        .and_then(|v| v.as_str())
        .and_then(canonical_folder_key);
    let c_folder = candidate
        .get("folder")
        .and_then(|v| v.as_str())
        .and_then(canonical_folder_key);
    if let (Some(wf), Some(cf)) = (&w_folder, &c_folder)
        && wf != cf
    {
        return false;
    }

    true
}

fn tab_has_only_standard_stub_keys(tb: &Value) -> bool {
    let Some(obj) = tb.as_object() else {
        return false;
    };
    obj.keys().all(|k| {
        matches!(
            k.as_str(),
            "id" | "name" | "active" | "root" | "named" | "focused_pane" | "focusedPane"
        )
    })
}

pub fn analyze_herdr_app_doc(val: &Value) -> DocAnalysis {
    let mut out = DocAnalysis::default();
    let Some(spaces) = val.get("spaces").and_then(|v| v.as_array()) else {
        return out;
    };

    let mut sp_id_counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut tb_id_counts: BTreeMap<(bool, String), usize> = BTreeMap::new();
    let mut term_occ: BTreeMap<String, Vec<usize>> = BTreeMap::new();

    for (si, sp) in spaces.iter().enumerate() {
        let space_id = sp
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let is_local = is_local_doc_space(sp);
        let name = sp
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let folder = sp
            .get("folder")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let branch = sp
            .get("branch")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let active = sp.get("active").and_then(|v| v.as_bool()).unwrap_or(false);
        let tabs_arr = sp.get("tabs").and_then(|v| v.as_array());
        let tab_count = tabs_arr.map(|a| a.len()).unwrap_or(0);

        if is_local && !space_id.is_empty() {
            *sp_id_counts.entry(space_id.clone()).or_insert(0) += 1;
        }
        out.spaces.push(SpaceOccurrence {
            space_idx: si,
            space_id: space_id.clone(),
            is_local,
            name,
            folder,
            branch,
            active,
            tab_count,
        });

        if let Some(tabs) = tabs_arr {
            for (ti, tb) in tabs.iter().enumerate() {
                let tab_id_raw = tb
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let tab_id_bare = normalize_doc_tab_id(&tab_id_raw);
                let tab_name = tb
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let tb_active = tb.get("active").and_then(|v| v.as_bool()).unwrap_or(false);
                let mut leaves = Vec::new();
                if let Some(root) = tb.get("root") {
                    collect_doc_leaves(root, &mut leaves);
                }
                let terminals: Vec<String> =
                    leaves.iter().filter_map(|l| l.terminal.clone()).collect();

                let is_disposable_adopt_stub = is_local
                    && leaves.len() == 1
                    && leaves[0].is_adopt_leaf
                    && !leaves[0].has_non_terminal_content
                    && tab_name.trim().is_empty()
                    && tab_has_only_standard_stub_keys(tb);

                let idx = out.tabs.len();
                if !tab_id_bare.is_empty() {
                    *tb_id_counts
                        .entry((is_local, tab_id_raw.clone()))
                        .or_insert(0) += 1;
                }
                if is_local {
                    for t in &terminals {
                        term_occ.entry(t.clone()).or_default().push(idx);
                    }
                }
                out.tabs.push(TabOccurrence {
                    space_idx: si,
                    tab_idx: ti,
                    space_id: space_id.clone(),
                    is_local,
                    tab_id_raw,
                    tab_id_bare,
                    tab_name,
                    active: tb_active,
                    leaves,
                    terminals,
                    is_disposable_adopt_stub,
                });
            }
        }
    }

    for (sid, c) in &sp_id_counts {
        if *c > 1 {
            out.duplicate_space_ids.insert(sid.clone());
        }
    }
    for ((_, tid), c) in tb_id_counts {
        if c > 1 {
            out.duplicate_tab_ids.insert(tid);
        }
    }
    for (term, occs) in &term_occ {
        if occs.len() > 1 {
            out.duplicate_terminals.insert(term.clone());
            let non_adopt: Vec<usize> = occs
                .iter()
                .copied()
                .filter(|&idx| out.tabs[idx].has_non_adopt_terminal(term))
                .collect();
            if non_adopt.len() == 1 {
                let winner = &out.tabs[non_adopt[0]];
                for &idx in occs {
                    if idx == non_adopt[0] {
                        continue;
                    }
                    let cand = &out.tabs[idx];
                    if cand.is_disposable_adopt_stub && cand.adopt_stub_terminal() == Some(term) {
                        out.redundant_adopt_stubs.insert(
                            (cand.space_idx, cand.tab_idx),
                            (winner.space_idx, winner.tab_idx),
                        );
                    } else {
                        out.unresolved_conflicts.push(format!(
                            "terminal {} attached to non-disposable occurrence ({},{}) alongside ({},{})",
                            term, cand.space_idx, cand.tab_idx, winner.space_idx, winner.tab_idx
                        ));
                    }
                }
            } else if non_adopt.len() > 1 {
                out.unresolved_conflicts.push(format!(
                    "terminal {} has {} non-adopt attachments",
                    term,
                    non_adopt.len()
                ));
            }
        }
    }

    let mut local_by_tid: BTreeMap<String, Vec<usize>> = BTreeMap::new();
    for (idx, t) in out.tabs.iter().enumerate() {
        if t.is_local
            && !t.tab_id_raw.is_empty()
            && !out
                .redundant_adopt_stubs
                .contains_key(&(t.space_idx, t.tab_idx))
        {
            local_by_tid
                .entry(t.tab_id_raw.clone())
                .or_default()
                .push(idx);
        }
    }
    for (tid, occs) in local_by_tid {
        if occs.len() > 1 {
            out.unresolved_conflicts.push(format!(
                "tab {} has {} non-redundant local occurrences",
                tid,
                occs.len()
            ));
        }
    }

    // Check remaining non-stub local space.id collisions for metadata compatibility
    for (sid, c) in sp_id_counts {
        if c <= 1 {
            continue;
        }
        let members: Vec<(usize, &Value)> = spaces
            .iter()
            .enumerate()
            .filter(|(si, sp)| {
                if !is_local_doc_space(sp)
                    || sp.get("id").and_then(|v| v.as_str()) != Some(sid.as_str())
                {
                    return false;
                }
                let sp_occ = &out.spaces[*si];
                let all_tabs_redundant = sp_occ.tab_count > 0
                    && (0..sp_occ.tab_count)
                        .all(|ti| out.redundant_adopt_stubs.contains_key(&(*si, ti)));
                !(all_tabs_redundant
                    && sp_occ.name.trim().is_empty()
                    && sp_occ.branch.trim().is_empty())
            })
            .collect();
        if members.len() > 1 {
            let &(win_si, winner) = members
                .iter()
                .max_by_key(|&&(si, sp)| duplicate_space_rank(sp, si))
                .unwrap();
            if members
                .iter()
                .any(|&(si, m)| si != win_si && spaces_metadata_compatible(winner, m))
            {
                out.mergeable_duplicate_space_ids.insert(sid);
            } else {
                out.unresolved_conflicts.push(format!(
                    "space {} has colliding local occurrences with incompatible metadata",
                    sid
                ));
            }
        }
    }

    out
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TerminalBinding {
    pub space_id: String,
    pub tab_id: String,
    pub pane_id: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CanonicalizeReport {
    pub changed: bool,
    pub removed_stub_tabs: Vec<(String, String)>,
    pub pruned_space_ids: Vec<String>,
    pub merged_space_ids: Vec<String>,
    pub terminal_bindings: BTreeMap<String, TerminalBinding>,
    pub unresolved_conflicts: Vec<String>,
}

fn is_anonymous_empty_local_space(sp: &Value) -> bool {
    let name_empty = sp
        .get("name")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().is_empty())
        .unwrap_or(true);
    let branch_empty = sp
        .get("branch")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().is_empty())
        .unwrap_or(true);
    let tabs_empty = sp
        .get("tabs")
        .and_then(|v| v.as_array())
        .map(|a| a.is_empty())
        .unwrap_or(true);
    is_local_doc_space(sp) && name_empty && branch_empty && tabs_empty
}

/// Conservative canonicalization:
/// - Removes ONLY proven redundant disposable `adopt:p:<term>` stub tabs that have an unambiguous non-adopt twin.
/// - Prunes ONLY anonymous local spaces that were emptied by removing those stubs.
/// - If two spaces still share an identical `space.id` after stub pruning (e.g. colliding spaces with disjoint tabs),
///   merges their disjoint tabs into the richer space object without dropping any tab.
/// - Remaps focus/recent/active cleanly without breaking surviving references.
/// - Guaranteed idempotent: `canonicalize(canonicalize(x)) == canonicalize(x)`.
pub fn canonicalize_herdr_app_doc(val: &mut Value) -> CanonicalizeReport {
    let analysis = analyze_herdr_app_doc(val);
    let mut report = CanonicalizeReport {
        unresolved_conflicts: analysis.unresolved_conflicts.clone(),
        ..Default::default()
    };

    let Some(spaces_len) = val
        .get("spaces")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
    else {
        return report;
    };

    let mut tab_remap: BTreeMap<String, (String, String)> = BTreeMap::new();
    let mut relocated_tab_ids: BTreeMap<String, String> = BTreeMap::new();
    let mut touched_spaces: BTreeSet<usize> = BTreeSet::new();

    if !analysis.redundant_adopt_stubs.is_empty() {
        let mut to_remove_by_space: BTreeMap<usize, BTreeSet<usize>> = BTreeMap::new();
        for (&(rem_si, rem_ti), &(win_si, win_ti)) in &analysis.redundant_adopt_stubs {
            to_remove_by_space.entry(rem_si).or_default().insert(rem_ti);
            touched_spaces.insert(rem_si);

            if let (Some(rem_tab), Some(win_tab)) = (
                analysis
                    .tabs
                    .iter()
                    .find(|t| t.space_idx == rem_si && t.tab_idx == rem_ti),
                analysis
                    .tabs
                    .iter()
                    .find(|t| t.space_idx == win_si && t.tab_idx == win_ti),
            ) {
                report
                    .removed_stub_tabs
                    .push((rem_tab.space_id.clone(), rem_tab.tab_id_raw.clone()));
                relocated_tab_ids.insert(rem_tab.tab_id_raw.clone(), win_tab.space_id.clone());
                if rem_tab.tab_id_raw != win_tab.tab_id_raw {
                    tab_remap.insert(
                        rem_tab.tab_id_raw.clone(),
                        (win_tab.space_id.clone(), win_tab.tab_id_raw.clone()),
                    );
                }
            }
        }

        if let Some(spaces) = val.get_mut("spaces").and_then(|v| v.as_array_mut()) {
            for (si, drop_tis) in &to_remove_by_space {
                if let Some(tabs) = spaces[*si].get_mut("tabs").and_then(|v| v.as_array_mut()) {
                    let mut idx = 0usize;
                    tabs.retain(|_| {
                        let keep = !drop_tis.contains(&idx);
                        idx += 1;
                        keep
                    });
                }
            }
        }
        report.changed = true;
    }

    let mut removed_space_ids: BTreeMap<String, String> = BTreeMap::new();
    if !touched_spaces.is_empty() {
        let mut space_winner_hint: BTreeMap<usize, String> = BTreeMap::new();
        for (&(rem_si, _), &(win_si, _)) in &analysis.redundant_adopt_stubs {
            if let Some(win_sp) = analysis.spaces.get(win_si) {
                space_winner_hint.insert(rem_si, win_sp.space_id.clone());
            }
        }

        if let Some(spaces) = val.get_mut("spaces").and_then(|v| v.as_array_mut()) {
            let mut keep_flags = vec![true; spaces_len];
            for &si in &touched_spaces {
                if si < spaces.len() && is_anonymous_empty_local_space(&spaces[si]) {
                    let sid = spaces[si]
                        .get("id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    keep_flags[si] = false;
                    report.pruned_space_ids.push(sid.clone());
                    if let Some(target_sid) = space_winner_hint.get(&si)
                        && target_sid != &sid
                    {
                        removed_space_ids.insert(sid, target_sid.clone());
                    }
                }
            }
            let mut idx = 0usize;
            spaces.retain(|_| {
                let keep = keep_flags[idx];
                idx += 1;
                keep
            });
        }
    }

    // Merge disjoint tabs of any remaining duplicate LOCAL space.id into the richer space object
    // (never merge across machine boundaries; leave remote spaces untouched).
    if let Some(spaces) = val.get_mut("spaces").and_then(|v| v.as_array_mut()) {
        let mut by_id: BTreeMap<String, Vec<usize>> = BTreeMap::new();
        for (i, sp) in spaces.iter().enumerate() {
            if !is_local_doc_space(sp) {
                continue;
            }
            let sid = sp.get("id").and_then(|v| v.as_str()).unwrap_or("");
            if !sid.is_empty() {
                by_id.entry(sid.to_string()).or_default().push(i);
            }
        }
        let mut drop_indices: BTreeSet<usize> = BTreeSet::new();
        for (sid, idxs) in by_id {
            if idxs.len() <= 1 {
                continue;
            }
            let winner_idx = *idxs
                .iter()
                .max_by_key(|&&i| duplicate_space_rank(&spaces[i], i))
                .unwrap();

            let compatible_losers: Vec<usize> = idxs
                .iter()
                .copied()
                .filter(|&i| {
                    i != winner_idx && spaces_metadata_compatible(&spaces[winner_idx], &spaces[i])
                })
                .collect();
            if compatible_losers.is_empty() {
                let msg = format!(
                    "space {} has colliding local occurrences with incompatible metadata",
                    sid
                );
                if !report.unresolved_conflicts.contains(&msg) {
                    report.unresolved_conflicts.push(msg);
                }
                continue;
            }
            let mut merged_tabs: Vec<Value> = Vec::new();
            let mut any_active = false;
            for &i in &idxs {
                if i != winner_idx && !compatible_losers.contains(&i) {
                    continue;
                }
                if spaces[i].get("active").and_then(|v| v.as_bool()) == Some(true) {
                    any_active = true;
                }
                if let Some(arr) = spaces[i].get("tabs").and_then(|v| v.as_array()) {
                    merged_tabs.extend(arr.iter().cloned());
                }
                if i != winner_idx {
                    drop_indices.insert(i);
                }
            }
            if let Some(obj) = spaces[winner_idx].as_object_mut() {
                obj.insert("tabs".into(), Value::Array(merged_tabs));
                if any_active {
                    obj.insert("active".into(), Value::Bool(true));
                }
            }
            report.merged_space_ids.push(sid);
            report.changed = true;
        }
        if !drop_indices.is_empty() {
            let mut i = 0usize;
            spaces.retain(|_| {
                let keep = !drop_indices.contains(&i);
                i += 1;
                keep
            });
        }
    }

    if report.changed {
        reconcile_focus_and_recent(val, &tab_remap, &relocated_tab_ids, &removed_space_ids);
    }

    let final_analysis = analyze_herdr_app_doc(val);
    let mut term_counts: BTreeMap<String, Vec<TerminalBinding>> = BTreeMap::new();
    for t in &final_analysis.tabs {
        if !t.is_local {
            continue;
        }
        for l in &t.leaves {
            if let Some(term) = &l.terminal {
                term_counts
                    .entry(term.clone())
                    .or_default()
                    .push(TerminalBinding {
                        space_id: t.space_id.clone(),
                        tab_id: t.tab_id_raw.clone(),
                        pane_id: l.pane_id.clone(),
                    });
            }
        }
    }
    for (term, binds) in term_counts {
        if binds.len() == 1 {
            report.terminal_bindings.insert(term, binds[0].clone());
        }
    }

    report
}

fn reconcile_focus_and_recent(
    val: &mut Value,
    tab_remap: &BTreeMap<String, (String, String)>,
    relocated_tab_ids: &BTreeMap<String, String>,
    removed_space_ids: &BTreeMap<String, String>,
) {
    let mut surviving_tabs: BTreeMap<String, String> = BTreeMap::new();
    let mut surviving_spaces: BTreeSet<String> = BTreeSet::new();
    if let Some(spaces) = val.get("spaces").and_then(|v| v.as_array()) {
        for sp in spaces {
            let sid = sp
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if !sid.is_empty() {
                surviving_spaces.insert(sid.clone());
            }
            if let Some(tabs) = sp.get("tabs").and_then(|v| v.as_array()) {
                for tb in tabs {
                    if let Some(tid) = tb.get("id").and_then(|v| v.as_str()) {
                        surviving_tabs
                            .entry(tid.to_string())
                            .or_insert_with(|| sid.clone());
                    }
                }
            }
        }
    }

    for key in ["focused_tab", "focusedTab"] {
        if let Some(cur) = val.get(key).and_then(|v| v.as_str()).map(str::to_string)
            && !surviving_tabs.contains_key(&cur)
            && let Some((_, new_tid)) = tab_remap.get(&cur)
        {
            val[key] = json!(new_tid);
        }
    }

    let focused_tab_now = val
        .get("focused_tab")
        .or_else(|| val.get("focusedTab"))
        .and_then(|v| v.as_str())
        .map(str::to_string);

    let focused_tab_relocated = focused_tab_now.as_deref().is_some_and(|ft| {
        tab_remap.values().any(|(_, new_tid)| new_tid == ft) || relocated_tab_ids.contains_key(ft)
    });

    for key in ["focused_space", "focusedSpace"] {
        if let Some(cur) = val.get(key).and_then(|v| v.as_str()).map(str::to_string) {
            if let Some(ft) = &focused_tab_now
                && let Some(sp_for_ft) = surviving_tabs.get(ft)
                && (!surviving_spaces.contains(&cur)
                    || (focused_tab_relocated && sp_for_ft != &cur)
                    || (removed_space_ids.contains_key(&cur) && sp_for_ft != &cur))
            {
                val[key] = json!(sp_for_ft);
                continue;
            }
            if !surviving_spaces.contains(&cur) {
                if let Some(new_sid) = removed_space_ids.get(&cur)
                    && surviving_spaces.contains(new_sid)
                {
                    val[key] = json!(new_sid);
                    continue;
                }
                if let Some(first_sp) = surviving_spaces.iter().next() {
                    val[key] = json!(first_sp);
                } else {
                    val[key] = Value::Null;
                }
            }
        }
    }

    if let Some(recent) = val.get_mut("recent").and_then(|v| v.as_array_mut()) {
        for item in recent.iter_mut() {
            if let Some(s) = item.as_str().map(str::to_string) {
                if !surviving_tabs.contains_key(&s)
                    && let Some((_, new_tid)) = tab_remap.get(&s)
                {
                    *item = json!(new_tid);
                }
            } else if let Some(obj) = item.as_object_mut() {
                if let Some(t) = obj.get("tab").and_then(|v| v.as_str()).map(str::to_string)
                    && !surviving_tabs.contains_key(&t)
                    && let Some((new_sid, new_tid)) = tab_remap.get(&t)
                {
                    obj.insert("tab".into(), json!(new_tid));
                    if obj.contains_key("space") {
                        obj.insert("space".into(), json!(new_sid));
                    }
                }
                if let Some(t) = obj.get("tab").and_then(|v| v.as_str()).map(str::to_string)
                    && let Some(win_sp) = relocated_tab_ids.get(&t)
                    && obj.contains_key("space")
                    && surviving_spaces.contains(win_sp)
                {
                    obj.insert("space".into(), json!(win_sp));
                }
                if let Some(s) = obj
                    .get("space")
                    .and_then(|v| v.as_str())
                    .map(str::to_string)
                    && !surviving_spaces.contains(&s)
                    && let Some(new_sid) = removed_space_ids.get(&s)
                {
                    obj.insert("space".into(), json!(new_sid));
                }
            }
        }
    }

    // Normalize active flags on spaces/tabs when multiple entries are active OR when focus relocated.
    let focused_space_now = val
        .get("focused_space")
        .or_else(|| val.get("focusedSpace"))
        .and_then(|v| v.as_str())
        .map(str::to_string);
    if let Some(spaces) = val.get_mut("spaces").and_then(|v| v.as_array_mut()) {
        let active_sp_indices: Vec<usize> = spaces
            .iter()
            .enumerate()
            .filter(|(_, sp)| sp.get("active").and_then(|v| v.as_bool()) == Some(true))
            .map(|(i, _)| i)
            .collect();
        let focused_sp_idx = focused_space_now.as_deref().and_then(|fs| {
            spaces
                .iter()
                .position(|sp| sp.get("id").and_then(|v| v.as_str()) == Some(fs))
        });
        let sp_needs_norm = active_sp_indices.len() > 1
            || (focused_tab_relocated && focused_sp_idx.is_some())
            || (!removed_space_ids.is_empty() && focused_sp_idx.is_some());
        if sp_needs_norm
            && let Some(keep_sp) = focused_sp_idx.or_else(|| active_sp_indices.first().copied())
        {
            for (i, sp) in spaces.iter_mut().enumerate() {
                if sp.get("active").is_some() || i == keep_sp {
                    sp["active"] = json!(i == keep_sp);
                }
            }
        }
        for sp in spaces.iter_mut() {
            let sp_id_here = sp
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if let Some(tabs) = sp.get_mut("tabs").and_then(|v| v.as_array_mut()) {
                let active_tb_indices: Vec<usize> = tabs
                    .iter()
                    .enumerate()
                    .filter(|(_, tb)| tb.get("active").and_then(|v| v.as_bool()) == Some(true))
                    .map(|(i, _)| i)
                    .collect();
                let focused_tb_idx = focused_tab_now.as_deref().and_then(|ft| {
                    tabs.iter()
                        .position(|tb| tb.get("id").and_then(|v| v.as_str()) == Some(ft))
                });
                let tb_needs_norm = active_tb_indices.len() > 1
                    || (focused_tab_relocated
                        && focused_space_now.as_deref() == Some(sp_id_here.as_str())
                        && focused_tb_idx.is_some());
                if tb_needs_norm
                    && let Some(keep_tb) =
                        focused_tb_idx.or_else(|| active_tb_indices.first().copied())
                {
                    for (i, tb) in tabs.iter_mut().enumerate() {
                        if tb.get("active").is_some() || i == keep_tb {
                            tb["active"] = json!(i == keep_tb);
                        }
                    }
                }
            }
        }
    }
}

/// Read-side runtime projection indices derived from raw `docs.json`.
/// Guarantees at most ONE winning `(space_idx, tab_idx)` per logical local tab_id
/// and excludes redundant adopt-stub spaces/panes from reconciler side effects,
/// while keeping raw presence sets exhaustive for orphan & missing-tab protection.
#[derive(Clone, Debug, Default)]
pub struct RuntimeDocProjection {
    /// Winning `space_idx` values for local project/space reconciliation (excludes anonymous stub-only spaces).
    pub winning_space_indices: BTreeSet<usize>,
    /// Winning `(space_idx, tab_idx)` pairs for local tab reconciliation (at most 1 per logical tab_id).
    pub winning_tab_occurrences: BTreeSet<(usize, usize)>,
    /// Winning `space_idx` per logical local `tab_id` (for enrichment lookup).
    pub tab_to_space_idx: BTreeMap<String, usize>,
    /// Redundant `adopt:p:<term>` pane IDs that should be excluded from projected `panes_by_tab`.
    pub redundant_adopt_pane_ids: BTreeSet<String>,
    /// Unresolved duplicate rich tab IDs whose conflicting runtime ticks are suppressed.
    pub suppressed_conflict_tabs: BTreeSet<String>,
    /// Exhaustive raw tab IDs (protects missing-tab pruning).
    pub raw_tab_ids: BTreeSet<String>,
    /// Unambiguous terminal bindings for label drift reconciliation.
    pub terminal_bindings: BTreeMap<String, TerminalBinding>,
    /// True if the raw document contains repairable duplicates.
    pub needs_self_heal: bool,
}

pub fn project_runtime_doc(val: &Value) -> RuntimeDocProjection {
    let analysis = analyze_herdr_app_doc(val);
    let mut proj = RuntimeDocProjection {
        needs_self_heal: analysis.needs_self_heal(),
        ..Default::default()
    };

    for t in &analysis.tabs {
        if t.is_local && !t.tab_id_raw.is_empty() {
            proj.raw_tab_ids.insert(t.tab_id_raw.clone());
        }
    }

    // Record redundant adopt pane IDs so projected panes_by_tab excludes them
    for &(rem_si, rem_ti) in analysis.redundant_adopt_stubs.keys() {
        if let Some(t) = analysis
            .tabs
            .iter()
            .find(|x| x.space_idx == rem_si && x.tab_idx == rem_ti)
        {
            for l in &t.leaves {
                if l.is_adopt_leaf {
                    proj.redundant_adopt_pane_ids.insert(l.pane_id.clone());
                }
            }
        }
    }

    // Map raw `(space_idx, tab_idx)` to the exact parsed indices produced by `parse_herdr_app_doc`,
    // which skips spaces with empty `id` and tabs with empty `id`.
    let mut raw_to_parsed_space: BTreeMap<usize, usize> = BTreeMap::new();
    let mut parsed_sp_counter = 0usize;
    for sp in &analysis.spaces {
        if !sp.space_id.is_empty() {
            raw_to_parsed_space.insert(sp.space_idx, parsed_sp_counter);
            parsed_sp_counter += 1;
        }
    }
    let mut raw_to_parsed_tab: BTreeMap<(usize, usize), (usize, usize)> = BTreeMap::new();
    let mut parsed_tb_counters: BTreeMap<usize, usize> = BTreeMap::new();
    for t in &analysis.tabs {
        if let Some(&p_si) = raw_to_parsed_space.get(&t.space_idx)
            && !t.tab_id_raw.is_empty()
        {
            let p_ti = parsed_tb_counters.entry(t.space_idx).or_insert(0);
            raw_to_parsed_tab.insert((t.space_idx, t.tab_idx), (p_si, *p_ti));
            *p_ti += 1;
        }
    }

    // Group non-redundant local tabs by tab_id_raw
    let mut non_redundant_by_tid: BTreeMap<String, Vec<&TabOccurrence>> = BTreeMap::new();
    for t in &analysis.tabs {
        if !t.is_local || t.tab_id_raw.is_empty() {
            continue;
        }
        if analysis
            .redundant_adopt_stubs
            .contains_key(&(t.space_idx, t.tab_idx))
        {
            continue;
        }
        non_redundant_by_tid
            .entry(t.tab_id_raw.clone())
            .or_default()
            .push(t);
    }

    let mut winning_raw_tabs: BTreeSet<(usize, usize)> = BTreeSet::new();
    for (tid, occs) in non_redundant_by_tid {
        if occs.len() > 1 {
            proj.suppressed_conflict_tabs.insert(tid);
            continue;
        }
        let t = occs[0];
        winning_raw_tabs.insert((t.space_idx, t.tab_idx));
        if let Some(&(p_si, p_ti)) = raw_to_parsed_tab.get(&(t.space_idx, t.tab_idx)) {
            proj.winning_tab_occurrences.insert((p_si, p_ti));
            proj.tab_to_space_idx.insert(tid, p_si);
            proj.winning_space_indices.insert(p_si);
        }
    }

    // Also include local non-stub empty spaces (e.g. newly created named project spaces with 0 tabs)
    let mut non_stub_spaces_by_id: BTreeMap<String, Vec<&SpaceOccurrence>> = BTreeMap::new();
    for sp in &analysis.spaces {
        if !sp.is_local || sp.space_id.is_empty() {
            continue;
        }
        let all_tabs_redundant = sp.tab_count > 0
            && (0..sp.tab_count).all(|ti| {
                analysis
                    .redundant_adopt_stubs
                    .contains_key(&(sp.space_idx, ti))
            });
        if all_tabs_redundant && sp.name.trim().is_empty() && sp.branch.trim().is_empty() {
            continue;
        }
        non_stub_spaces_by_id
            .entry(sp.space_id.clone())
            .or_default()
            .push(sp);
    }
    for (_, occs) in non_stub_spaces_by_id {
        if let Some(best) = occs.iter().max_by_key(|sp| {
            (
                !sp.name.trim().is_empty() as u8,
                !sp.branch.trim().is_empty() as u8,
                sp.tab_count,
                usize::MAX - sp.space_idx,
            )
        }) && let Some(&p_si) = raw_to_parsed_space.get(&best.space_idx)
        {
            proj.winning_space_indices.insert(p_si);
        }
    }

    // Compute unambiguous terminal bindings from winning tabs
    let mut term_counts: BTreeMap<String, Vec<TerminalBinding>> = BTreeMap::new();
    for t in &analysis.tabs {
        if !winning_raw_tabs.contains(&(t.space_idx, t.tab_idx)) {
            continue;
        }
        for l in &t.leaves {
            if let Some(term) = &l.terminal {
                term_counts
                    .entry(term.clone())
                    .or_default()
                    .push(TerminalBinding {
                        space_id: t.space_id.clone(),
                        tab_id: t.tab_id_raw.clone(),
                        pane_id: l.pane_id.clone(),
                    });
            }
        }
    }
    for (term, binds) in term_counts {
        if binds.len() == 1 {
            proj.terminal_bindings.insert(term, binds[0].clone());
        }
    }

    proj
}

/// Survivor-aware rename: resolves the canonical surviving occurrence before mutating
/// so first-match never hits a disposable adopt stub.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RenameOutcome {
    Applied,
    AlreadyCorrect,
    Missing,
    Ambiguous,
}

pub fn sync_tab_name_canonical(val: &mut Value, tab_id: &str, new_name: &str) -> RenameOutcome {
    let analysis = analyze_herdr_app_doc(val);
    let target_bare = normalize_doc_tab_id(tab_id);
    let candidates: Vec<&TabOccurrence> = analysis
        .tabs
        .iter()
        .filter(|t| {
            t.is_local
                && (t.tab_id_raw == tab_id || t.tab_id_bare == target_bare)
                && !analysis
                    .redundant_adopt_stubs
                    .contains_key(&(t.space_idx, t.tab_idx))
        })
        .collect();

    if candidates.is_empty() {
        return RenameOutcome::Missing;
    }
    if candidates.len() > 1 {
        return RenameOutcome::Ambiguous;
    }
    let winner = candidates[0];
    let Some(spaces) = val.get_mut("spaces").and_then(|v| v.as_array_mut()) else {
        return RenameOutcome::Missing;
    };
    let Some(tabs) = spaces[winner.space_idx]
        .get_mut("tabs")
        .and_then(|v| v.as_array_mut())
    else {
        return RenameOutcome::Missing;
    };
    let tb = &mut tabs[winner.tab_idx];
    let cur = tb.get("name").and_then(|v| v.as_str()).unwrap_or("");
    if cur == new_name {
        return RenameOutcome::AlreadyCorrect;
    }
    tb["name"] = json!(new_name);
    if tb.get("named").is_some() {
        tb["named"] = json!(!new_name.trim().is_empty());
    }
    RenameOutcome::Applied
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AttachOutcome {
    AttachedChanged {
        space_id: String,
        tab_id: String,
        created_space: bool,
    },
    AttachedUnchanged {
        space_id: String,
        tab_id: String,
    },
    Conflict(String),
}

/// Terminal-aware attachment transaction for inserting a tab (with optional owned terminal(s))
/// into `docs.json` without ever creating duplicate space IDs, tab IDs, or terminal attachments.
#[allow(clippy::too_many_arguments)]
pub fn attach_tab_transaction(
    val: &mut Value,
    target_tab_id: &str,
    preferred_space_id: &str,
    minted_space_id: &str,
    space_folder: &str,
    space_name: &str,
    branch: Option<&str>,
    tab_name: &str,
    root_val: Value,
    owned_terminals: &[String],
    fresh_space_id_gen: &mut dyn FnMut() -> String,
) -> AttachOutcome {
    if !val.is_object() {
        *val = json!({ "spaces": [] });
    }
    if val.get("spaces").and_then(|v| v.as_array()).is_none() {
        val["spaces"] = json!([]);
    }

    let bare = normalize_doc_tab_id(target_tab_id);
    let analysis = analyze_herdr_app_doc(val);

    // 1. Check all existing occurrences of owned terminals (handles labeled AND unlabeled adoption under any ID)
    let mut disposable_stub_spaces: BTreeSet<usize> = BTreeSet::new();
    if !owned_terminals.is_empty() {
        let mut non_adopt_owners: BTreeSet<(usize, usize)> = BTreeSet::new();
        for term in owned_terminals {
            for t in analysis
                .tabs
                .iter()
                .filter(|t| t.is_local && t.terminals.iter().any(|x| x == term))
            {
                if t.is_disposable_adopt_stub {
                    disposable_stub_spaces.insert(t.space_idx);
                } else {
                    non_adopt_owners.insert((t.space_idx, t.tab_idx));
                }
            }
        }
        if non_adopt_owners.len() == 1 {
            let &(si, ti) = non_adopt_owners.iter().next().unwrap();
            let existing = analysis
                .tabs
                .iter()
                .find(|t| t.space_idx == si && t.tab_idx == ti)
                .unwrap();
            let all_present = owned_terminals
                .iter()
                .all(|term| existing.terminals.iter().any(|x| x == term));
            if existing.tab_id_bare == bare && all_present {
                let rep = canonicalize_herdr_app_doc(val);
                if rep.changed {
                    return AttachOutcome::AttachedChanged {
                        space_id: existing.space_id.clone(),
                        tab_id: existing.tab_id_raw.clone(),
                        created_space: false,
                    };
                }
                return AttachOutcome::AttachedUnchanged {
                    space_id: existing.space_id.clone(),
                    tab_id: existing.tab_id_raw.clone(),
                };
            }
            return AttachOutcome::Conflict(format!(
                "owned terminal(s) already attached to non-adopt tab {}",
                existing.tab_id_raw
            ));
        } else if non_adopt_owners.len() > 1 {
            return AttachOutcome::Conflict(
                "owned terminals span multiple non-adopt attachments".to_string(),
            );
        }
    }

    // 2. Check if target_tab_id is already occupied by any incompatible tab
    //    (exempt ONLY disposable adopt stubs proven to belong to `owned_terminals`).
    let is_owned_stub = |t: &TabOccurrence| -> bool {
        t.is_disposable_adopt_stub
            && t.adopt_stub_terminal()
                .is_some_and(|term| owned_terminals.iter().any(|ot| ot == term))
    };
    let existing_tid_blocking: Vec<&TabOccurrence> = analysis
        .tabs
        .iter()
        .filter(|t| t.is_local && t.tab_id_bare == bare && !is_owned_stub(t))
        .collect();
    if !existing_tid_blocking.is_empty() {
        if owned_terminals.is_empty()
            && existing_tid_blocking.len() == 1
            && !existing_tid_blocking[0].is_disposable_adopt_stub
        {
            return AttachOutcome::AttachedUnchanged {
                space_id: existing_tid_blocking[0].space_id.clone(),
                tab_id: existing_tid_blocking[0].tab_id_raw.clone(),
            };
        }
        return AttachOutcome::Conflict(format!(
            "tab_id {} already occupied by incompatible tab",
            bare
        ));
    }

    // 3. Resolve destination space (excluding disposable anonymous stub containers)
    let target_canon = canonical_folder_key(space_folder);
    let spaces = val["spaces"].as_array_mut().unwrap();
    let is_disposable_container = |si: usize, sp: &Value| -> bool {
        if !disposable_stub_spaces.contains(&si) {
            return false;
        }
        let name_empty = sp
            .get("name")
            .and_then(|v| v.as_str())
            .map(|s| s.trim().is_empty())
            .unwrap_or(true);
        let tab_len = sp
            .get("tabs")
            .and_then(|v| v.as_array())
            .map(|a| a.len())
            .unwrap_or(0);
        name_empty && tab_len == 1
    };

    let dest_idx = spaces
        .iter()
        .enumerate()
        .position(|(i, sp)| {
            !preferred_space_id.is_empty()
                && is_local_doc_space(sp)
                && !is_disposable_container(i, sp)
                && sp.get("id").and_then(|v| v.as_str()) == Some(preferred_space_id)
        })
        .or_else(|| {
            if space_name == "No project" {
                spaces.iter().enumerate().position(|(i, sp)| {
                    is_local_doc_space(sp)
                        && !is_disposable_container(i, sp)
                        && sp.get("name").and_then(|v| v.as_str()) == Some("No project")
                })
            } else if let Some(tc) = &target_canon {
                spaces.iter().enumerate().position(|(i, sp)| {
                    !is_disposable_container(i, sp)
                        && is_local_doc_space(sp)
                        && sp
                            .get("folder")
                            .and_then(|v| v.as_str())
                            .and_then(canonical_folder_key)
                            .as_deref()
                            == Some(tc.as_str())
                })
            } else {
                None
            }
        });

    let tab_obj = json!({
        "id": bare,
        "name": tab_name,
        "active": spaces.is_empty(),
        "root": root_val,
    });

    let (final_sid, created_space) = if let Some(sp_idx) = dest_idx {
        let sp = &mut spaces[sp_idx];
        let sid = sp
            .get("id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(minted_space_id)
            .to_string();
        if sp.get("tabs").and_then(|v| v.as_array()).is_none() {
            sp["tabs"] = json!([]);
        }
        sp["tabs"].as_array_mut().unwrap().push(tab_obj);
        (sid, false)
    } else {
        let occupied_ids: BTreeSet<String> = spaces
            .iter()
            .enumerate()
            .filter(|(i, sp)| !is_disposable_container(*i, sp))
            .filter_map(|(_, sp)| sp.get("id").and_then(|v| v.as_str()).map(str::to_string))
            .collect();
        let chosen_sid = if !minted_space_id.is_empty() && !occupied_ids.contains(minted_space_id) {
            minted_space_id.to_string()
        } else {
            let mut cand = fresh_space_id_gen();
            while occupied_ids.contains(&cand) {
                cand = fresh_space_id_gen();
            }
            cand
        };
        let is_first = spaces.is_empty();
        let mut new_sp = serde_json::Map::new();
        new_sp.insert("id".into(), json!(chosen_sid));
        new_sp.insert("name".into(), json!(space_name));
        new_sp.insert("folder".into(), json!(space_folder));
        new_sp.insert("machine".into(), Value::Null);
        if let Some(br) = branch
            && !br.is_empty()
        {
            new_sp.insert("branch".into(), json!(br));
        }
        new_sp.insert("active".into(), json!(is_first));
        new_sp.insert("tabs".into(), json!([tab_obj]));
        spaces.push(Value::Object(new_sp));
        (chosen_sid, true)
    };

    // 4. Absorb any owned disposable adopt stubs in the same transaction
    if !owned_terminals.is_empty() {
        canonicalize_herdr_app_doc(val);
    }

    AttachOutcome::AttachedChanged {
        space_id: final_sid,
        tab_id: bare,
        created_space,
    }
}

/// Placement label drift check: repairs stale/mismatched `herdr.space` or `herdr.tab` placement
/// labels on terminals that already carry placement labels, without touching unlabeled terminals
/// or overwriting human-readable `where` presentation labels.
pub fn compute_placement_label_patch(
    current_labels: &BTreeMap<String, String>,
    expected_space_id: &str,
    expected_tab_id: &str,
    require_present: bool,
) -> Option<BTreeMap<String, String>> {
    let cur_space = current_labels
        .get("herdr.space")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    let cur_tab = current_labels
        .get("herdr.tab")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty());
    let bare = normalize_doc_tab_id(expected_tab_id);
    let space_needs_patch = if require_present {
        cur_space != Some(expected_space_id)
    } else {
        cur_space.is_some_and(|s| s != expected_space_id)
    };
    let tab_needs_patch = if require_present {
        cur_tab != Some(bare.as_str())
    } else {
        cur_tab.is_some_and(|t| t != bare.as_str())
    };
    if !space_needs_patch && !tab_needs_patch {
        return None;
    }
    let mut patch = BTreeMap::new();
    if space_needs_patch {
        patch.insert("herdr.space".into(), expected_space_id.to_string());
    }
    if tab_needs_patch {
        patch.insert("herdr.tab".into(), bare);
    }
    if !patch.is_empty()
        && current_labels
            .get("herdr.seen")
            .map(|s| s.trim().is_empty())
            .unwrap_or(true)
    {
        patch.insert("herdr.seen".into(), "1".into());
    }
    if patch.is_empty() { None } else { Some(patch) }
}

/// Safe detach-first rollback compensator:
/// - Detaches ONLY tabs exclusively owned by `owned_terminal` (or matching `target_tab_id` when no terminal was spawned)
/// - Never removes unrelated split panes or pre-existing spaces
/// - Prunes a space ONLY when its id matches `created_space_id` AND it is now empty
/// - Returns `(changed, removed_space_id)`
pub fn rollback_detach_owned_tab(
    val: &mut Value,
    target_tab_id: Option<&str>,
    owned_terminal: Option<&str>,
    created_space_id: Option<&str>,
) -> (bool, Option<String>) {
    let Some(spaces) = val.get_mut("spaces").and_then(|v| v.as_array_mut()) else {
        return (false, None);
    };
    let target_bare = target_tab_id.map(normalize_doc_tab_id);
    let mut changed = false;

    for sp in spaces.iter_mut() {
        if !is_local_doc_space(sp) {
            continue;
        }
        if let Some(tabs) = sp.get_mut("tabs").and_then(|v| v.as_array_mut()) {
            let before = tabs.len();
            tabs.retain(|tb| {
                let mut leaves = Vec::new();
                if let Some(r) = tb.get("root") {
                    collect_doc_leaves(r, &mut leaves);
                }
                if let Some(term) = owned_terminal {
                    let only_owned_term = leaves.len() == 1
                        && leaves[0].terminal.as_deref() == Some(term)
                        && !leaves[0].has_non_terminal_content;
                    return !only_owned_term;
                }
                if let Some(tb_bare) = &target_bare {
                    let id_matches = tb
                        .get("id")
                        .and_then(|v| v.as_str())
                        .is_some_and(|s| normalize_doc_tab_id(s) == *tb_bare);
                    if id_matches && leaves.iter().all(|l| l.terminal.is_none()) {
                        return false;
                    }
                }
                true
            });
            if tabs.len() != before {
                changed = true;
            }
        }
    }

    let mut removed_sp = None;
    if let Some(csid) = created_space_id {
        let before = spaces.len();
        spaces.retain(|sp| {
            let sid = sp.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let empty = sp
                .get("tabs")
                .and_then(|v| v.as_array())
                .map(|a| a.is_empty())
                .unwrap_or(true);
            if is_local_doc_space(sp) && sid == csid && empty {
                removed_sp = Some(csid.to_string());
                false
            } else {
                true
            }
        });
        if spaces.len() != before {
            changed = true;
        }
    }

    (changed, removed_sp)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remove_terminal_from_tab_keeps_fixed_sizes_and_drops_emptied_splits() {
        let block = |id: &str, term: &str, size: Value| json!({ "id": id, "type": "block", "size": size, "content": { "terminal": term } });
        let weight = |w: f64| json!({ "weight": w });
        let mut tab = json!({ "id": "tb", "root": { "id": "root", "type": "row", "children": [
            block("a", "t-a", weight(1.0)),
            { "id": "col", "type": "column", "size": weight(2.0), "children": [
                block("x", "t-x", weight(1.0))
            ] },
            block("mod", "t-b", json!({ "px": 240 }))
        ] } });

        assert_eq!(
            remove_terminal_from_tab(&mut tab, "t-none"),
            PaneRemoval::NotFound
        );
        assert_eq!(
            remove_terminal_from_tab(&mut tab, "t-x"),
            PaneRemoval::Removed
        );
        assert_eq!(
            tab["root"]["children"],
            json!([
                block("a", "t-a", weight(3.0)),
                block("mod", "t-b", json!({ "px": 240 }))
            ])
        );
        assert_eq!(
            remove_terminal_from_tab(&mut tab, "t-a"),
            PaneRemoval::Removed
        );
        assert_eq!(
            tab["root"]["children"],
            json!([block("mod", "t-b", json!({ "px": 240 }))])
        );
        assert_eq!(
            remove_terminal_from_tab(&mut tab, "t-b"),
            PaneRemoval::LastPane
        );
    }

    fn make_rich_root(pane_id: &str, term: &str) -> Value {
        json!({
            "id": format!("row_{pane_id}"),
            "type": "row",
            "children": [{
                "id": pane_id,
                "type": "block",
                "size": { "weight": 1.0 },
                "content": { "terminal": term }
            }]
        })
    }

    fn make_adopt_space(sp_id: &str, folder: &str, tab_id: &str, term: &str) -> Value {
        json!({
            "id": sp_id,
            "name": "",
            "folder": folder,
            "tabs": [{
                "id": tab_id,
                "name": "",
                "root": {
                    "id": tab_id,
                    "type": "row",
                    "children": [{
                        "id": format!("adopt:p:{term}"),
                        "type": "block",
                        "content": { "terminal": term }
                    }]
                }
            }]
        })
    }

    /// Anonymized replica of the real v750 forensic layout (3 spaces: stub + rich + stub)
    fn make_forensic_replica_doc() -> Value {
        json!({
            "spaces": [
                {
                    "id": "sp_unrelated_0",
                    "name": "other-repo",
                    "folder": "/workspace/other-repo",
                    "active": true,
                    "tabs": [{
                        "id": "tb_other_0",
                        "name": "Other Tab",
                        "active": true,
                        "root": make_rich_root("p_other_0", "t0")
                    }]
                },
                make_adopt_space("sp_dup_repo", "/workspace/.worktrees/wt-a", "tb_session_a", "t_a"),
                {
                    "id": "sp_dup_repo",
                    "name": "sample-project",
                    "folder": "/workspace/sample-project",
                    "branch": "keep/session-a",
                    "machine": null,
                    "active": false,
                    "tabs": [
                        {
                            "id": "tb_session_a",
                            "name": "Session A title",
                            "active": true,
                            "root": make_rich_root("p_real_a", "t_a")
                        },
                        {
                            "id": "tb_session_b",
                            "name": "Session B title",
                            "active": false,
                            "root": make_rich_root("p_real_b", "t_b")
                        }
                    ]
                },
                make_adopt_space("sp_stub_b", "/workspace/.worktrees/wt-b", "tb_session_b", "t_b")
            ]
        })
    }

    #[test]
    fn forensic_f1_to_f6_analyze_project_repair_idempotent() {
        let mut doc = make_forensic_replica_doc();
        let raw_before = collect_raw_doc_terminals(&doc);

        let a = analyze_herdr_app_doc(&doc);
        assert!(a.duplicate_space_ids.contains("sp_dup_repo"));
        assert!(a.duplicate_tab_ids.contains("tb_session_a"));
        assert!(a.duplicate_tab_ids.contains("tb_session_b"));
        assert!(a.duplicate_terminals.contains("t_a"));
        assert!(a.duplicate_terminals.contains("t_b"));
        assert_eq!(a.redundant_adopt_stubs.len(), 2);
        assert!(a.needs_self_heal());
        assert!(a.unresolved_conflicts.is_empty());

        // Pre-repair runtime projection yields exactly 1 occurrence per logical tab & excludes adopt panes
        let proj = project_runtime_doc(&doc);
        assert_eq!(proj.tab_to_space_idx.get("tb_session_a"), Some(&2));
        assert_eq!(proj.tab_to_space_idx.get("tb_session_b"), Some(&2));
        assert!(proj.redundant_adopt_pane_ids.contains("adopt:p:t_a"));
        assert!(proj.redundant_adopt_pane_ids.contains("adopt:p:t_b"));
        assert!(!proj.winning_space_indices.contains(&1));
        assert!(!proj.winning_space_indices.contains(&3));
        assert!(proj.winning_space_indices.contains(&2));
        assert_eq!(collect_raw_doc_terminals(&doc), raw_before);

        // Repair removes 2 adopt stubs + 2 anonymous containers, preserving all terminals
        let rep1 = canonicalize_herdr_app_doc(&mut doc);
        assert!(rep1.changed);
        assert_eq!(rep1.removed_stub_tabs.len(), 2);
        assert_eq!(rep1.pruned_space_ids.len(), 2);
        assert_eq!(doc["spaces"].as_array().unwrap().len(), 2);
        assert_eq!(collect_raw_doc_terminals(&doc), raw_before);
        assert_eq!(
            rep1.terminal_bindings.get("t_a"),
            Some(&TerminalBinding {
                space_id: "sp_dup_repo".into(),
                tab_id: "tb_session_a".into(),
                pane_id: "p_real_a".into(),
            })
        );
        assert_eq!(
            rep1.terminal_bindings.get("t_b"),
            Some(&TerminalBinding {
                space_id: "sp_dup_repo".into(),
                tab_id: "tb_session_b".into(),
                pane_id: "p_real_b".into(),
            })
        );

        // Label patch check: matching herdr.space/tab with human-readable `where` produces NO patch
        let mut lbls = BTreeMap::new();
        lbls.insert("herdr.space".into(), "sp_dup_repo".into());
        lbls.insert("herdr.tab".into(), "tb_session_b".into());
        lbls.insert("herdr.seen".into(), "1".into());
        lbls.insert("where".into(), "wt-b / 1".into());
        assert_eq!(
            compute_placement_label_patch(&lbls, "sp_dup_repo", "tb_session_b", false),
            None
        );
        assert_eq!(
            compute_placement_label_patch(&BTreeMap::new(), "sp_dup_repo", "tb_session_b", false),
            None
        );
        let handoff_patch =
            compute_placement_label_patch(&BTreeMap::new(), "sp_dup_repo", "tb_session_b", true)
                .expect("handoff terminal with missing placement labels must be patched");
        assert_eq!(
            handoff_patch.get("herdr.space").map(String::as_str),
            Some("sp_dup_repo")
        );
        assert_eq!(
            handoff_patch.get("herdr.tab").map(String::as_str),
            Some("tb_session_b")
        );

        // Second repair is exact no-op (idempotent)
        let after1 = doc.clone();
        let rep2 = canonicalize_herdr_app_doc(&mut doc);
        assert!(!rep2.changed);
        assert_eq!(doc, after1);
    }

    #[test]
    fn forensic_f7_rename_before_heal_targets_rich_survivor() {
        let mut doc = make_forensic_replica_doc();
        assert_eq!(
            sync_tab_name_canonical(&mut doc, "tb_session_a", "Renamed A"),
            RenameOutcome::Applied
        );
        canonicalize_herdr_app_doc(&mut doc);
        assert_eq!(doc["spaces"][1]["tabs"][0]["name"], json!("Renamed A"));

        // Clearing name to "" when stub already had "" still updates the rich tab
        let mut doc2 = make_forensic_replica_doc();
        assert_eq!(
            sync_tab_name_canonical(&mut doc2, "tb_session_a", ""),
            RenameOutcome::Applied
        );
        canonicalize_herdr_app_doc(&mut doc2);
        assert_eq!(doc2["spaces"][1]["tabs"][0]["name"], json!(""));
    }

    #[test]
    fn forensic_f8_focus_and_recent_remapping() {
        let mut doc = make_forensic_replica_doc();
        doc["focused_space"] = json!("sp_stub_b");
        doc["focused_tab"] = json!("tb_session_b");
        doc["recent"] = json!([
            "tb_session_b",
            { "tab": "tb_session_b", "space": "sp_stub_b" }
        ]);
        let rep = canonicalize_herdr_app_doc(&mut doc);
        assert!(rep.changed);
        assert_eq!(doc["focused_space"], json!("sp_dup_repo"));
        assert_eq!(doc["focused_tab"], json!("tb_session_b"));
        assert_eq!(doc["recent"][1]["space"], json!("sp_dup_repo"));
    }

    #[test]
    fn adoption_and_cas_races_r1_to_r9() {
        let mut seq = 0usize;
        let mut next_id = || {
            seq += 1;
            format!("sp_fresh_{seq}")
        };

        // Labeled adoption with matching minted IDs + different worktree folder
        let mut doc = json!({ "spaces": [
            make_adopt_space("sp_mint1", "/wt/a", "tb_a", "t1")
        ]});
        let r1 = attach_tab_transaction(
            &mut doc,
            "tb_a",
            "",
            "sp_mint1",
            "/repo/proj",
            "proj",
            Some("feat/a"),
            "Session A",
            make_rich_root("p_a", "t1"),
            &["t1".into()],
            &mut next_id,
        );
        assert_eq!(
            r1,
            AttachOutcome::AttachedChanged {
                space_id: "sp_mint1".into(),
                tab_id: "tb_a".into(),
                created_space: true,
            }
        );
        assert_eq!(doc["spaces"].as_array().unwrap().len(), 1);

        // Unlabeled adoption under completely different generated space & tab IDs
        doc["spaces"].as_array_mut().unwrap().push(make_adopt_space(
            "sp_unlabeled_99",
            "/wt/b",
            "tb_unlabeled_99",
            "t2",
        ));
        let r2 = attach_tab_transaction(
            &mut doc,
            "tb_b",
            "",
            "sp_mint2",
            "/repo/proj",
            "proj",
            Some("feat/b"),
            "Session B",
            make_rich_root("p_b", "t2"),
            &["t2".into()],
            &mut next_id,
        );
        assert_eq!(
            r2,
            AttachOutcome::AttachedChanged {
                space_id: "sp_mint1".into(),
                tab_id: "tb_b".into(),
                created_space: false,
            }
        );
        assert_eq!(doc["spaces"].as_array().unwrap().len(), 1);
        assert_eq!(doc["spaces"][0]["tabs"].as_array().unwrap().len(), 2);

        // Replay already-correct attachment -> AttachedUnchanged (not error, no kill)
        let r_replay = attach_tab_transaction(
            &mut doc,
            "tb_b",
            "",
            "sp_mint2",
            "/repo/proj",
            "proj",
            Some("feat/b"),
            "Session B",
            make_rich_root("p_b", "t2"),
            &["t2".into()],
            &mut next_id,
        );
        assert_eq!(
            r_replay,
            AttachOutcome::AttachedUnchanged {
                space_id: "sp_mint1".into(),
                tab_id: "tb_b".into(),
            }
        );

        // Occupied unrelated minted space_id -> allocates fresh unused ID
        let r_occ = attach_tab_transaction(
            &mut doc,
            "tb_c",
            "",
            "sp_mint1",
            "/repo/other",
            "other",
            None,
            "Session C",
            make_rich_root("p_c", "t3"),
            &["t3".into()],
            &mut next_id,
        );
        assert_eq!(
            r_occ,
            AttachOutcome::AttachedChanged {
                space_id: "sp_fresh_1".into(),
                tab_id: "tb_c".into(),
                created_space: true,
            }
        );

        // Incompatible target tab_id -> Conflict, no overwrite
        let snap = doc.clone();
        let r_conf = attach_tab_transaction(
            &mut doc,
            "tb_b",
            "",
            "sp_new",
            "/repo/proj",
            "proj",
            None,
            "Conflict",
            make_rich_root("p_x", "t_other"),
            &["t_other".into()],
            &mut next_id,
        );
        assert!(matches!(r_conf, AttachOutcome::Conflict(_)));
        assert_eq!(doc, snap);
    }

    #[test]
    fn preservation_and_rollback_safety() {
        // Standalone adopt:p: tab survives untouched
        let mut solo =
            json!({ "spaces": [make_adopt_space("sp_solo", "/tmp", "tb_solo", "t_solo")] });
        let before = solo.clone();
        assert!(!canonicalize_herdr_app_doc(&mut solo).changed);
        assert_eq!(solo, before);

        // Mixed nested split [adopt:p:t1, p2:t2] is never dropped
        let mut split_doc = json!({ "spaces": [
            { "id": "sp1", "name": "repo", "folder": "/repo", "tabs": [{ "id": "tb1", "name": "Rich", "root": make_rich_root("p1", "t1") }] },
            { "id": "sp2", "name": "", "folder": "/wt", "tabs": [{ "id": "tb2", "name": "", "root": {
                "id": "row_split", "type": "row", "children": [
                    { "id": "adopt:p:t1", "type": "block", "content": { "terminal": "t1" } },
                    { "id": "p2", "type": "block", "content": { "terminal": "t2" } }
                ]
            }}]}
        ]});
        let raw_before = collect_raw_doc_terminals(&split_doc);
        let rep = canonicalize_herdr_app_doc(&mut split_doc);
        assert!(!rep.changed);
        assert!(!rep.unresolved_conflicts.is_empty());
        assert_eq!(collect_raw_doc_terminals(&split_doc), raw_before);

        // Colliding space.id with compatible metadata merges all disjoint tabs without losing data
        let mut col_doc = json!({ "spaces": [
            { "id": "sp_dup", "name": "Repo", "folder": "/repo", "tabs": [{ "id": "tb1", "name": "One", "root": make_rich_root("p1", "t1") }] },
            { "id": "sp_dup", "name": "", "folder": "/repo", "tabs": [{ "id": "tb2", "name": "Two", "root": make_rich_root("p2", "t2") }] }
        ]});
        assert!(canonicalize_herdr_app_doc(&mut col_doc).changed);
        assert_eq!(col_doc["spaces"].as_array().unwrap().len(), 1);
        assert_eq!(col_doc["spaces"][0]["tabs"].as_array().unwrap().len(), 2);

        // Colliding space.id with conflicting project folders MUST be preserved and reported, not merged
        let mut conflict_sp_doc = json!({ "spaces": [
            { "id": "sp_dup", "name": "RepoA", "folder": "/repo-a", "tabs": [{ "id": "tb1", "name": "One", "root": make_rich_root("p1", "t1") }] },
            { "id": "sp_dup", "name": "RepoB", "folder": "/repo-b", "tabs": [{ "id": "tb2", "name": "Two", "root": make_rich_root("p2", "t2") }] }
        ]});
        let conflict_before = conflict_sp_doc.clone();
        let conflict_analysis = analyze_herdr_app_doc(&conflict_sp_doc);
        assert!(!conflict_analysis.needs_self_heal());
        assert!(!conflict_analysis.unresolved_conflicts.is_empty());
        let conflict_rep = canonicalize_herdr_app_doc(&mut conflict_sp_doc);
        assert!(!conflict_rep.changed);
        assert!(!conflict_rep.unresolved_conflicts.is_empty());
        assert_eq!(conflict_sp_doc, conflict_before);

        // Duplicate rich tab IDs: projection suppresses flip-flop while raw sets remain exhaustive
        let dup_rich = json!({ "spaces": [
            { "id": "sp1", "name": "A", "folder": "/a", "tabs": [{ "id": "tb_same", "name": "One", "root": make_rich_root("p1", "t1") }] },
            { "id": "sp2", "name": "B", "folder": "/b", "tabs": [{ "id": "tb_same", "name": "Two", "root": make_rich_root("p2", "t2") }] }
        ]});
        let proj = project_runtime_doc(&dup_rich);
        assert!(proj.suppressed_conflict_tabs.contains("tb_same"));
        assert!(proj.winning_tab_occurrences.is_empty());
        let raw_terms = collect_raw_doc_terminals(&dup_rich);
        assert!(raw_terms.contains("t1"));
        assert!(raw_terms.contains("t2"));
        assert!(proj.raw_tab_ids.contains("tb_same"));

        // Rollback preserves pre-existing space, prunes created space only when empty, is idempotent
        let mut rb_doc = json!({ "spaces": [
            { "id": "sp_pre", "name": "Pre", "folder": "/pre", "tabs": [
                { "id": "tb_own", "name": "Moved", "root": make_rich_root("p_own", "t_own") }
            ]}
        ]});
        let (ch1, rm1) =
            rollback_detach_owned_tab(&mut rb_doc, Some("tb_own"), Some("t_own"), None);
        assert!(ch1);
        assert_eq!(rm1, None);
        assert_eq!(rb_doc["spaces"].as_array().unwrap().len(), 1);
        let (ch2, _) = rollback_detach_owned_tab(&mut rb_doc, Some("tb_own"), Some("t_own"), None);
        assert!(!ch2);

        // Remote space with same space.id as local space MUST NEVER be merged across machines
        let mut cross_machine = json!({ "spaces": [
            { "id": "sp_shared", "name": "LocalRepo", "folder": "/repo", "machine": "local", "tabs": [{ "id": "tb1", "name": "L", "root": make_rich_root("p1", "t1") }] },
            { "id": "sp_shared", "name": "RemoteRepo", "folder": "/repo", "machine": "mac-b", "tabs": [{ "id": "tb2", "name": "R", "root": make_rich_root("p2", "t2") }] }
        ]});
        let cm_before = cross_machine.clone();
        assert!(!canonicalize_herdr_app_doc(&mut cross_machine).changed);
        assert_eq!(cross_machine, cm_before);

        // Unrelated adopt stub occupying target_tab_id must be rejected as Conflict
        let mut unrelated_stub_doc = json!({ "spaces": [
            make_adopt_space("sp_other_stub", "/wt/other", "tb_target", "t_unrelated")
        ]});
        let mut seq = 0usize;
        let mut next_id = || {
            seq += 1;
            format!("sp_new_{seq}")
        };
        let conf = attach_tab_transaction(
            &mut unrelated_stub_doc,
            "tb_target",
            "",
            "sp_new",
            "/repo/proj",
            "proj",
            None,
            "New",
            make_rich_root("p_new", "t_incoming"),
            &["t_incoming".into()],
            &mut next_id,
        );
        assert!(matches!(conf, AttachOutcome::Conflict(_)));

        // Focus remapping when original space survives (has another tab) still updates focused_space
        let mut focus_surv = json!({
            "focused_space": "sp_mixed",
            "focused_tab": "tb_stub_alias",
            "spaces": [
                {
                    "id": "sp_mixed",
                    "name": "Mixed",
                    "folder": "/mixed",
                    "tabs": [
                        { "id": "tb_keep", "name": "Keep", "root": make_rich_root("p_keep", "t_keep") },
                        { "id": "tb_stub_alias", "name": "", "root": { "id": "tb_stub_alias", "type": "row", "children": [{ "id": "adopt:p:t_real", "type": "block", "content": { "terminal": "t_real" } }] } }
                    ]
                },
                {
                    "id": "sp_dest",
                    "name": "Dest",
                    "folder": "/dest",
                    "tabs": [
                        { "id": "tb_real", "name": "Real", "root": make_rich_root("p_real", "t_real") }
                    ]
                }
            ]
        });
        assert!(canonicalize_herdr_app_doc(&mut focus_surv).changed);
        assert_eq!(focus_surv["focused_tab"], json!("tb_real"));
        assert_eq!(focus_surv["focused_space"], json!("sp_dest"));
    }
}
