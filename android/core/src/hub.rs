//! All machines merged into one state.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

use serde_json::Value;

use crate::model::*;
use crate::projects::{
    GitByCore, Project, comparison_path, folder_leaf, git_at, is_scratch_folder,
};
use crate::snooze::{SnoozePreset, snooze_presets};
use crate::state::{MachineState, Snapshot, facts};
use crate::titles::display_title;

/// One saved machine and its connection.
#[derive(uniffi::Record)]
pub struct MachineInput {
    pub conn_id: String,
    pub label: String,
    /// The SSH connection is up.
    pub online: bool,
    /// herdr-keepd answers on it.
    pub keepd: bool,
    pub state: Arc<MachineState>,
}

/// How to reach the herdr-keepd that knows one core.
#[derive(uniffi::Record, Clone, Debug, PartialEq)]
pub struct CoreRoute {
    pub core_id: String,
    pub conn_id: String,
    pub peer_alias: Option<String>,
    pub machine_name: String,
    pub available: bool,
}

#[derive(uniffi::Record, Clone, Debug, PartialEq)]
pub struct MachineName {
    pub core_id: String,
    pub name: String,
}

#[derive(uniffi::Record, Clone, Copy, Debug, PartialEq, Eq)]
pub struct HubCounts {
    pub needs_you: i32,
    pub working: i32,
}

/// One immutable state of all machines.
#[derive(uniffi::Object, Debug, Default, PartialEq)]
pub struct HubView {
    pub(crate) threads: Vec<Thread>,
    /// Saved projects, not merged across cores.
    pub(crate) projects: Vec<Project>,
    pub(crate) cores: Vec<CoreRoute>,
    pub(crate) git: GitByCore,
    pub(crate) conn_ids: Vec<String>,
    pub(crate) names: Vec<MachineName>,
    /// core id → the snooze presets its daemon has set.
    pub(crate) snooze: HashMap<String, Value>,
    /// Core ids whose daemon must not load a thread again when it leaves a shelf.
    pub(crate) no_resume: HashSet<String>,
}

/// The address of a machine's terminal on a connection that knows the machine as `alias`.
#[uniffi::export]
pub fn terminal_address(alias: Option<String>, terminal: String) -> String {
    address(alias.as_deref(), &terminal)
}

/// Which connection carries a core's terminals, and the core's alias there. It depends on SSH
/// alone: if it followed herdr-keepd, a daemon restart would detach the open terminal.
fn terminal_route<'a>(
    core: &str,
    machines: &'a [(MachineInput, Arc<Snapshot>)],
) -> Option<(&'a MachineInput, &'a Snapshot, Option<&'a str>)> {
    let mut best = None;
    for (input, snap) in machines {
        let Some(alias) = snap.alias(core) else {
            continue;
        };
        let has_terminals = alias.is_some_and(|alias| {
            let own = |a: &String| a.strip_prefix(alias).is_some_and(|r| r.starts_with('/'));
            snap.terminals.keys().any(own)
        });
        let rank =
            4 * i32::from(input.online) + 2 * i32::from(alias.is_none()) + i32::from(has_terminals);
        if best.as_ref().is_none_or(|(known, _)| rank > *known) {
            best = Some((rank, (input, &**snap, alias)));
        }
    }
    best.map(|(_, route)| route)
}

fn address(alias: Option<&str>, terminal: &str) -> String {
    match alias {
        Some(alias) if !terminal.contains('/') => format!("{alias}/{terminal}"),
        _ => terminal.to_owned(),
    }
}

fn filled(s: Option<String>) -> Option<String> {
    s.filter(|s| !s.trim().is_empty())
}

impl HubView {
    fn derive(machines: Vec<MachineInput>) -> Self {
        let machines: Vec<_> = machines
            .into_iter()
            .map(|m| {
                let snap = m.state.snapshot();
                (m, snap)
            })
            .collect();
        let mut preferred: Vec<(CoreRoute, &Snapshot)> = Vec::new();
        for (input, snap) in &machines {
            for (core, _) in &snap.keep {
                let Some(alias) = snap.alias(core) else {
                    continue;
                };
                let route = CoreRoute {
                    core_id: core.clone(),
                    conn_id: input.conn_id.clone(),
                    peer_alias: alias.map(str::to_owned),
                    machine_name: snap
                        .names
                        .get(core)
                        .map(String::as_str)
                        .or(alias)
                        .unwrap_or(&input.label)
                        .to_owned(),
                    available: input.online
                        && input.keepd
                        && (alias.is_none() || !snap.broken_peers.contains(core)),
                };
                match preferred.iter_mut().find(|(r, _)| r.core_id == *core) {
                    None => preferred.push((route, snap)),
                    Some(known) => {
                        let old = &known.0;
                        if route.available && !old.available
                            || route.available == old.available
                                && alias.is_none()
                                && old.peer_alias.is_some()
                        {
                            *known = (route, snap);
                        }
                    }
                }
            }
        }
        let mut view = HubView {
            conn_ids: machines.iter().map(|(m, _)| m.conn_id.clone()).collect(),
            ..Default::default()
        };
        for (route, snap) in &preferred {
            view.add_core(route, snap, &machines);
        }
        view.names = preferred
            .iter()
            .map(|(r, _)| MachineName {
                core_id: r.core_id.clone(),
                name: r.machine_name.clone(),
            })
            .collect();
        // A directly connected machine shows the name the user gave it, also before its
        // daemon answers.
        for (input, snap) in &machines {
            let Some(core) = snap.local_core_id.clone() else {
                continue;
            };
            if input.label.trim().is_empty() {
                continue;
            }
            let name = input.label.clone();
            match view.names.iter_mut().find(|n| n.core_id == core) {
                Some(known) => known.name = name,
                None => view.names.push(MachineName {
                    core_id: core,
                    name,
                }),
            }
        }
        view.mark_handoffs(&preferred);
        view.cores = preferred.into_iter().map(|(route, _)| route).collect();
        view
    }

    /// The daemon that runs a handoff lists it, also when the thread is on another machine. It names other
    /// machines in its own way, and tab ids can repeat, so only Core ids tell which thread and target it is.
    fn mark_handoffs(&mut self, machines: &[(CoreRoute, &Snapshot)]) {
        let mut running = HashMap::new();
        for (route, snap) in machines {
            let lister = route.core_id.as_str();
            let handoffs = snap
                .keep_machine(lister)
                .map_or(&[][..], |m| m.facts.list("active_handoffs"));
            for h in handoffs {
                let core = |id: &str, name: &str| {
                    let own = matches!(h.at(name).as_str(), None | Some("local"));
                    h.at(id).as_str().or(own.then_some(lister))
                };
                let ended = matches!(
                    h.at("status").as_str(),
                    Some("completed" | "cancelled" | "failed")
                );
                // An older daemon does not tell the Core of another machine.
                if let (false, Some(source), Some(tab)) = (
                    ended,
                    core("srcCoreId", "srcMachine"),
                    h.at("srcTabId").as_str(),
                ) {
                    running.insert((source, tab), core("targetCoreId", "targetMachine"));
                }
            }
        }
        let name = |core: &str| {
            let shown = self.names.iter().find(|n| n.core_id == core);
            shown.map(|n| &n.name).or_else(|| {
                let mut snaps = machines.iter().map(|(_, snap)| snap);
                snaps.find_map(|snap| snap.names.get(core))
            })
        };
        let marks: Vec<_> = self
            .threads
            .iter()
            .map(|t| {
                let s = &t.session;
                let now = running.get(&(s.core_id.as_str(), s.tab_id.as_str()));
                let target = now.copied().unwrap_or_else(|| match &t.moved_to {
                    Some(MovedTo::Core(core)) => Some(core),
                    // The ids of moved threads are random.
                    Some(MovedTo::Tab(tab)) => self
                        .threads
                        .iter()
                        .find(|t| t.session.tab_id == *tab)
                        .map(|t| t.session.core_id.as_str()),
                    None => None,
                });
                (now.is_some(), target.and_then(name).cloned())
            })
            .collect();
        for (t, (handing_off, target)) in self.threads.iter_mut().zip(marks) {
            t.session.handing_off = handing_off;
            t.session.handoff_target = target;
        }
    }

    fn add_core(
        &mut self,
        route: &CoreRoute,
        snap: &Snapshot,
        machines: &[(MachineInput, Arc<Snapshot>)],
    ) {
        let core = route.core_id.as_str();
        let (Some(machine), Some((link, link_snap, alias))) =
            (snap.keep_machine(core), terminal_route(core, machines))
        else {
            return;
        };
        let mut git = HashMap::new();
        for (cwd, value) in facts(machine, "git_cache") {
            let info = GitInfo::parse(value, cwd);
            git.insert(comparison_path(cwd), info.clone());
            git.insert(comparison_path(&info.cwd), info.clone());
            if let Some(canonical) = &info.canonical_cwd {
                git.insert(comparison_path(canonical), info.clone());
            }
        }
        let mut prs = HashMap::new();
        for (_, value) in facts(machine, "pr_cache") {
            if let (Some(root), Some(branch), false) = (
                value.text("root"),
                value.text("branch"),
                value.flag("none") == Some(true),
            ) {
                prs.insert((comparison_path(&root), branch), PullRequest::parse(value));
            }
        }
        let settings = machine.facts.at("settings");
        let scratch_base = settings.text("scratchBaseDir");
        if settings.at("snoozePresets").is_array() {
            self.snooze
                .insert(core.into(), settings.at("snoozePresets").clone());
        }
        if settings.flag("autoResumeOnUnsettle") == Some(false) {
            self.no_resume.insert(core.into());
        }
        let live_layouts = link_snap.layouts.get(core);
        let layouts: &[TabLayout] = live_layouts
            .or_else(|| snap.layouts.get(core))
            .map_or(&[], |l| l.as_slice());
        // Keep the herdr-app document's order for desktop's stable sort ties.
        let ordered = layouts
            .iter()
            .filter_map(|l| Some((machine.session(&l.tab_id)?, Some(l))))
            .chain(
                machine
                    .sessions
                    .iter()
                    .filter(|(id, _)| layouts.iter().all(|l| l.tab_id != *id))
                    .map(|(_, v)| (v, None)),
            );
        let place = Route {
            core_id: core,
            peer_alias: alias,
            conn_id: &link.conn_id,
            machine_name: &route.machine_name,
        };
        for (value, layout) in ordered {
            let Some((mut t, mut titles)) = parse_thread(value, &place) else {
                continue;
            };
            let panes = layout.map_or(&[][..], |l| &l.terminals);
            let mut live_cwd = None;
            if !t.session.unloaded {
                for pane in panes {
                    let Some(term) = link_snap.terminals.get(&address(alias, pane)) else {
                        continue;
                    };
                    if term.finished {
                        continue;
                    }
                    live_cwd = live_cwd.or_else(|| filled(term.cwd.clone()));
                    let title = term.agent_title.as_ref().or(term.title.as_ref());
                    titles.terminal = titles.terminal.or_else(|| {
                        let own =
                            |t: &&String| *t != pane && Some(t.as_str()) != pane.rsplit('/').next();
                        filled(title.filter(own).cloned())
                    });
                    if live_cwd.is_some() && titles.terminal.is_some() {
                        break;
                    }
                }
            }
            if let Some(l) = layout {
                t.space_id = Some(l.space_id.clone());
                t.space_name = Some(l.space_name.clone());
                t.space_folder = l.space_folder.clone();
                titles.tab = Some(l.tab_name.clone());
            }
            t.cwd = filled(t.cwd.take())
                .or(live_cwd)
                .or_else(|| t.space_folder.clone());
            let repo = git_at(Some(&git), t.cwd.as_deref())
                .or_else(|| git_at(Some(&git), t.space_folder.as_deref()));
            let s = &mut t.session;
            s.branch = filled(s.branch.take()).or_else(|| repo.and_then(|r| r.branch.clone()));
            let base = scratch_base.as_deref();
            s.is_scratch = s.is_scratch
                // Herdr's saved name for the space without a project, not UI text.
                || t.space_name.as_deref() == Some("No project")
                || is_scratch_folder(t.cwd.as_deref(), base, repo)
                || is_scratch_folder(t.space_folder.as_deref(), base, repo);
            if s.pull_requests.is_empty() {
                let root = repo.and_then(|r| r.root.as_deref()).or(t.cwd.as_deref());
                if let (Some(root), Some(branch)) = (root, &s.branch) {
                    let key = (comparison_path(root), branch.clone());
                    s.pull_requests.extend(prs.get(&key).cloned());
                }
            }
            for child in &mut s.children {
                child.terminal = address(alias, &child.address);
            }
            // Another connection's document may be older: it names the thread, but its panes
            // are not attached.
            let live = live_layouts.and_then(|l| l.iter().find(|l| l.tab_id == s.tab_id));
            s.tabs = tabs(s, live.map_or(&[][..], |l| &l.terminals), alias, link_snap);
            t.has_layout = live.is_some();
            t.display_title = display_title(&t, &titles);
            self.threads.push(t);
        }
        for (_, p) in facts(machine, "projects") {
            let Some(folder) = p.filled("folder") else {
                continue;
            };
            if is_scratch_folder(
                Some(&folder),
                scratch_base.as_deref(),
                git_at(Some(&git), Some(&folder)),
            ) {
                continue;
            }
            self.projects.push(Project {
                key: p.text("key").unwrap_or_else(|| folder.clone()),
                name: p
                    .filled("name")
                    .unwrap_or_else(|| folder_leaf(&folder).to_owned()),
                color: parse_color(p.at("color").as_str()),
                core_id: core.into(),
                conn_id: route.conn_id.clone(),
                peer_alias: route.peer_alias.clone(),
                machine_name: route.machine_name.clone(),
                is_scratch: false,
                registered: true,
                custom_name: p.flag("customName") == Some(true),
                custom_color: p.flag("customColor") == Some(true),
                favicon_path: p.filled("faviconPath"),
                updated_at: p
                    .int("updatedAt")
                    .or_else(|| p.int("createdAt"))
                    .unwrap_or(0),
                folder,
            });
        }
        self.git.insert(core.into(), git);
    }

    /// Whether an action on this thread should also load it again. `restoring` it from the
    /// archive also counts a thread whose tab is gone.
    pub(crate) fn should_resume(&self, s: &Session, restoring: bool) -> bool {
        let has_layout = || {
            let known = self.threads.iter().find(|t| t.session.key == s.key);
            known.is_some_and(|t| t.has_layout)
        };
        !self.no_resume.contains(&s.core_id) && (s.unloaded || restoring && !has_layout())
    }
}

fn tabs(s: &Session, panes: &[String], alias: Option<&str>, snap: &Snapshot) -> Vec<ThreadTab> {
    let mut out: Vec<ThreadTab> = panes
        .iter()
        .enumerate()
        .map(|(i, pane)| {
            let address = address(alias, pane);
            let term = snap.terminals.get(&address);
            let foreground = term.and_then(|t| t.foreground.clone());
            ThreadTab {
                name: s.agent.clone().filter(|_| i == 0).or(foreground),
                pane: Some(i as u32),
                status: term.and_then(|t| t.status.clone()),
                child: None,
                address,
            }
        })
        .collect();
    for child in &s.children {
        if out.iter().any(|t| t.address == child.terminal) {
            continue;
        }
        let name = child
            .name
            .as_ref()
            .or(child.agent.as_ref())
            .unwrap_or(&child.address);
        out.push(ThreadTab {
            address: child.terminal.clone(),
            name: Some(name.clone()),
            pane: None,
            status: child.status.clone(),
            child: Some(child.clone()),
        });
    }
    out
}

/// Merge the machines. None when nothing changed since `previous`.
#[uniffi::export]
pub fn derive_hub(
    previous: Option<Arc<HubView>>,
    machines: Vec<MachineInput>,
) -> Option<Arc<HubView>> {
    let view = HubView::derive(machines);
    (previous.as_deref() != Some(&view)).then(|| Arc::new(view))
}

#[uniffi::export]
impl HubView {
    /// Every thread, archived ones included, in workspace order.
    pub fn sessions(&self) -> Vec<Session> {
        self.threads.iter().map(|t| t.session.clone()).collect()
    }

    pub fn projects(&self) -> Vec<Project> {
        self.projects.clone()
    }

    pub fn cores(&self) -> Vec<CoreRoute> {
        self.cores.clone()
    }

    pub fn machine_names(&self) -> Vec<MachineName> {
        self.names.clone()
    }

    pub fn counts(&self) -> HubCounts {
        let count =
            |f: fn(&Session) -> bool| self.threads.iter().filter(|t| f(&t.session)).count() as i32;
        HubCounts {
            needs_you: count(|s| s.needs_you),
            working: count(|s| s.working && s.shelf.is_open()),
        }
    }

    /// When a thread can be snoozed until, by its machine's settings. `zone` is an IANA name.
    pub fn snooze_presets(&self, core_id: String, now_ms: i64, zone: String) -> Vec<SnoozePreset> {
        snooze_presets(self.snooze.get(&core_id), now_ms, &zone)
    }
}

/// A palette index for each machine. The user's choices come first; the others avoid them.
#[uniffi::export]
pub fn machine_color_indices(
    mut core_ids: Vec<String>,
    chosen: HashMap<String, i32>,
    colors: i32,
) -> HashMap<String, i32> {
    let mut used = std::collections::HashSet::new();
    let mut out = HashMap::new();
    for id in &core_ids {
        if let Some(&index) = chosen.get(id).filter(|i| (0..colors).contains(*i)) {
            out.insert(id.clone(), index);
            used.insert(index);
        }
    }
    core_ids.sort_by_cached_key(|id| utf16(id));
    for id in core_ids {
        if out.contains_key(&id) {
            continue;
        }
        // The hash of Java's String, so that machines keep the colors they had.
        let hash = id
            .encode_utf16()
            .fold(0i32, |h, c| h.wrapping_mul(31).wrapping_add(c.into()));
        let mut index = hash.rem_euclid(colors);
        while used.contains(&index) && (used.len() as i32) < colors {
            index = (index + 1) % colors;
        }
        used.insert(index);
        out.insert(id, index);
    }
    out
}

// --- alerts ---

#[derive(uniffi::Enum, Clone, Copy, Debug, PartialEq, Eq)]
pub enum AlertKind {
    NeedsYou,
    Finished,
    /// Take back an alert that no longer applies.
    Clear,
}

#[derive(uniffi::Record, Clone, Debug, PartialEq, Eq)]
pub struct Alert {
    pub session_key: String,
    pub kind: AlertKind,
}

#[derive(Default)]
struct Seen {
    /// session key → (needed you, last turn)
    threads: HashMap<String, (bool, i64)>,
    /// core id → connection of each machine whose threads were listed before. What a machine
    /// already had when it was first listed is no news; a new thread there is.
    cores: HashMap<String, String>,
}

/// Decides which changes of the threads are worth an alert.
#[derive(uniffi::Object, Default)]
pub struct AlertTracker(Mutex<Seen>);

#[uniffi::export]
impl AlertTracker {
    #[uniffi::constructor]
    pub fn new() -> Arc<Self> {
        Arc::default()
    }

    /// `visible`: the thread on screen. `allowed`: the platform shows alerts at all; without
    /// it, changes count as seen.
    pub fn update(
        &self,
        view: Arc<HubView>,
        alert_on_done: bool,
        visible: Option<String>,
        allowed: bool,
    ) -> Vec<Alert> {
        let mut seen = self.0.lock().unwrap();
        // A machine that is removed and added again starts over.
        seen.cores.retain(|_, conn| view.conn_ids.contains(conn));
        let mut alerts = Vec::new();
        for t in &view.threads {
            let s = &t.session;
            let before = seen
                .threads
                .insert(s.key.clone(), (s.needs_you, s.last_turn));
            if !allowed || !seen.cores.contains_key(&s.core_id) {
                continue;
            }
            let needed = before.is_some_and(|(needed, _)| needed);
            let finished = || {
                alert_on_done
                    && before.is_some_and(|(_, turn)| s.last_turn > turn)
                    && !s.working
                    && !s.needs_you
                    && s.shelf.is_open()
            };
            let kind = if visible.as_ref() == Some(&s.key) {
                AlertKind::Clear
            } else if s.needs_you && !needed {
                AlertKind::NeedsYou
            } else if finished() {
                AlertKind::Finished
            } else if needed && !s.needs_you {
                AlertKind::Clear
            } else {
                continue;
            };
            alerts.push(Alert {
                session_key: s.key.clone(),
                kind,
            });
        }
        for route in &view.cores {
            seen.cores
                .insert(route.core_id.clone(), route.conn_id.clone());
        }
        alerts
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::state::tests::{end, state};
    use serde_json::json;

    /// A machine that has core `x` as itself (`alias` None) or as a peer.
    struct Seen<'a> {
        conn: &'a str,
        alias: Option<&'a str>,
        keepd: bool,
        ssh: bool,
        known: bool,
    }
    fn seen<'a>(conn: &'a str, alias: Option<&'a str>) -> Seen<'a> {
        Seen {
            conn,
            alias,
            keepd: true,
            ssh: true,
            known: true,
        }
    }

    fn input(m: &Seen) -> MachineInput {
        let state = state();
        state.set_local_core(m.conn);
        if let Some(alias) = m.alias {
            state.apply_hc_event(&json!({
                "method": "snapshot", "params": {"terminals": [{"address": format!("{alias}/t1")}]},
            }));
        }
        if m.known {
            end(
                &state,
                Some(json!({
                    "local_core_id": m.conn,
                    "machines": [{"core_id": "x", "machine": m.alias, "sessions": {"t": {"id": "t"}}}],
                })),
            );
        }
        MachineInput {
            conn_id: m.conn.into(),
            label: m.conn.into(),
            online: m.ssh,
            keepd: m.keepd && m.ssh,
            state,
        }
    }

    /// Connection and alias of the thread's terminals, then the connection to its daemon.
    fn routes(machines: &[Seen]) -> (String, Option<String>, String) {
        let view = HubView::derive(machines.iter().map(input).collect());
        let s = &view.threads[0].session;
        (
            s.conn_id.clone(),
            s.peer_alias.clone(),
            view.cores[0].conn_id.clone(),
        )
    }
    fn route(conn: &str, alias: Option<&str>, daemon: &str) -> (String, Option<String>, String) {
        (conn.into(), alias.map(Into::into), daemon.into())
    }

    // Guards: I5
    #[test]
    fn a_daemon_restart_leaves_the_terminal_on_its_connection() {
        let peer = || seen("y", Some("x-peer"));
        assert_eq!(routes(&[peer(), seen("x", None)]), route("x", None, "x"));
        // The daemon can still be reached through the peer.
        let down = Seen {
            keepd: false,
            ..seen("x", None)
        };
        assert_eq!(routes(&[peer(), down]), route("x", None, "y"));
        // The app started while the direct daemon was down.
        let unknown = Seen {
            keepd: false,
            known: false,
            ..seen("x", None)
        };
        assert_eq!(routes(&[peer(), unknown]), route("x", None, "y"));

        let b = || seen("z", Some("b"));
        assert_eq!(
            routes(&[seen("y", Some("a")), b()]),
            route("y", Some("a"), "y")
        );
        let a_down = Seen {
            keepd: false,
            ..seen("y", Some("a"))
        };
        assert_eq!(routes(&[a_down, b()]), route("y", Some("a"), "z"));
    }

    #[test]
    fn a_lost_connection_moves_the_terminal_to_the_peer() {
        let lost = Seen {
            keepd: false,
            ssh: false,
            ..seen("x", None)
        };
        assert_eq!(
            routes(&[lost, seen("y", Some("x-peer"))]),
            route("y", Some("x-peer"), "y")
        );
    }

    fn play(sessions: Value, facts: Value, terminals: Value, doc: Value) -> HubView {
        let state = state();
        let mut machine = facts;
        machine["core_id"] = json!("core");
        machine["sessions"] = sessions;
        state.play(
            terminals.to_string(),
            HashMap::from([("core".into(), doc.to_string())]),
            json!({"local_core_id": "core", "machines": [machine]}).to_string(),
        );
        HubView::derive(vec![MachineInput {
            conn_id: "conn".into(),
            label: "Mine".into(),
            online: true,
            keepd: true,
            state,
        }])
    }

    #[test]
    fn a_thread_combines_its_session_layout_terminals_and_repository() {
        let view = play(
            json!({
                "t": {"id": "t", "liveAgent": "claude", "children": {"items": [
                    {"address": "t2", "name": "helper"}, {"address": "t9", "agent": "codex", "status": "working"},
                ]}},
                "late": {"id": "late", "residency": "unloaded"},
            }),
            json!({
                "git_cache": {"/work/tool": {"root": "/work/tool", "branch": "fix", "isGit": true}},
                "pr_cache": {"1": {"root": "/work/tool/", "branch": "fix", "number": 7}},
                "projects": {"p": {"folder": "/work/tool/", "color": "#010203"}, "home": {"folder": "/home/me"}},
                "active_handoffs": [{"srcTabId": "t", "status": "running", "targetMachine": "box", "targetCoreId": "core"}],
            }),
            json!([
                {"address": "t1", "cwd": "/work/tool", "title": "⠋ Fix login", "status": "working"},
                {"address": "t2", "foreground": {"name": "vim"}},
            ]),
            json!({"spaces": [{"id": "s", "name": "tool", "tabs": [{"id": "t", "name": "1", "root": {
                "children": [{"content": {"terminal": "t1"}}, {"children": [{"content": {"terminal": "t2"}}]}],
            }}]}]}),
        );
        let t = &view.threads[0];
        let s = &t.session;
        assert_eq!(t.display_title.as_deref(), Some("Fix login"));
        assert_eq!(
            (t.cwd.as_deref(), s.branch.as_deref()),
            (Some("/work/tool"), Some("fix"))
        );
        assert_eq!(s.pull_requests, [PullRequest { number: Some(7) }]);
        assert_eq!(
            (s.handing_off, s.handoff_target.as_deref()),
            (true, Some("Mine"))
        );
        let tabs: Vec<_> = s
            .tabs
            .iter()
            .map(|t| (t.address.as_str(), t.name.as_deref(), t.pane))
            .collect();
        assert_eq!(
            tabs,
            [
                ("t1", Some("claude"), Some(0)),
                ("t2", Some("vim"), Some(1)),
                ("t9", Some("codex"), None)
            ],
        );
        assert!(!view.should_resume(s, false) && !view.should_resume(s, true));
        let late = &view.threads[1].session;
        assert!(view.should_resume(late, false) && view.should_resume(late, true));
        // The home folder is no project.
        assert_eq!(view.projects.len(), 1);
        assert_eq!(
            (view.projects[0].name.as_str(), view.projects[0].color),
            ("tool", Some(0xff010203))
        );
        assert_eq!(
            view.names,
            [MachineName {
                core_id: "core".into(),
                name: "Mine".into()
            }]
        );
    }

    /// `machines` as the daemon of core "a" answers. It calls "b" bee and "c" cee.
    fn hub_of(machines: Value) -> HubView {
        let state = state();
        let peers = json!([{"core_id": "b", "name": "bee"}, {"core_id": "c", "name": "cee"}]);
        let answer = json!({"local_core_id": "a", "machines": machines, "peers": peers});
        state.play("[]".into(), HashMap::new(), answer.to_string());
        HubView::derive(vec![MachineInput {
            conn_id: "conn".into(),
            label: "Mine".into(),
            online: true,
            keepd: true,
            state,
        }])
    }

    /// (core, handing off, target) of each thread that says something about a handoff.
    fn handoffs(view: &HubView) -> Vec<(&str, bool, Option<&str>)> {
        view.threads
            .iter()
            .map(|t| &t.session)
            .filter(|s| s.handing_off || s.handoff_target.is_some())
            .map(|s| {
                (
                    s.core_id.as_str(),
                    s.handing_off,
                    s.handoff_target.as_deref(),
                )
            })
            .collect()
    }

    // Guards: I3
    #[test]
    fn a_handoff_marks_the_thread_that_moves_whoever_runs_it() {
        // Every Core counts the ids of adopted terminals from the start.
        const TAB: &str = "adopt:tb:t3";
        let running = |lister: &str, handoff: Value| {
            let machine = |core: &str| {
                let listed = if core == lister {
                    json!([handoff])
                } else {
                    json!([])
                };
                json!({"core_id": core, "machine": (core != "a").then_some(core),
                    "sessions": {TAB: {"id": TAB}}, "active_handoffs": listed})
            };
            hub_of(json!([machine("a"), machine("b"), machine("c")]))
        };
        let handoff = |src: Value, target: Value| {
            let mut h = json!({"srcTabId": TAB, "status": "running"});
            for part in [src, target] {
                h.as_object_mut()
                    .unwrap()
                    .extend(part.as_object().unwrap().clone());
            }
            h
        };
        let here = || json!({"srcMachine": "local"});
        let to_here = || json!({"targetMachine": "local"});
        let from = |core: &str| json!({"srcMachine": "its-name", "srcCoreId": core});
        let to = |core: &str| json!({"targetMachine": "its-name", "targetCoreId": core});
        for (lister, h, expected) in [
            ("a", handoff(here(), to("b")), ("a", true, Some("bee"))),
            (
                "a",
                handoff(from("b"), to_here()),
                ("b", true, Some("Mine")),
            ),
            ("a", handoff(from("b"), to("c")), ("b", true, Some("cee"))),
            ("b", handoff(from("c"), to_here()), ("c", true, Some("bee"))),
            ("b", handoff(from("a"), to_here()), ("a", true, Some("bee"))),
            ("b", handoff(here(), to("x")), ("b", true, None)),
        ] {
            assert_eq!(handoffs(&running(lister, h.clone())), [expected], "{h}");
        }
        // An older daemon does not tell whose thread it is.
        let old = handoff(json!({"srcMachine": "cee"}), to_here());
        assert_eq!(handoffs(&running("b", old)), []);
        let mut failed = handoff(from("b"), to_here());
        failed["status"] = json!("failed");
        assert_eq!(handoffs(&running("a", failed)), []);
    }

    // Guards: I3
    #[test]
    fn a_moved_thread_names_its_target_as_this_phone_does() {
        let moved = |lineage: Value| {
            let view = hub_of(json!([
                {"core_id": "a", "sessions": {"new": {"id": "new"}}},
                {"core_id": "b", "machine": "bee", "sessions": {"old": {"id": "old", "handoffLineage": lineage}}},
            ]));
            view.threads
                .iter()
                .find_map(|t| t.session.handoff_target.clone())
        };
        let to = |core: &str| {
            moved(json!({"toMachine": "its-name", "toCoreId": core, "toTabId": "gone"}))
        };
        assert_eq!(to("a").as_deref(), Some("Mine"));
        assert_eq!(to("c").as_deref(), Some("cee"));
        assert_eq!(to("x"), None);
        // Stored by an older daemon: the machine that has the thread is the target.
        let old = |tab: &str| moved(json!({"toMachine": "local", "toTabId": tab}));
        assert_eq!(old("new").as_deref(), Some("Mine"));
        assert_eq!(old("gone"), None);
        assert_eq!(moved(json!({"fromMachine": "local"})), None);
    }

    // Guards: I6
    #[test]
    fn panes_come_only_from_the_connection_that_carries_the_terminals() {
        let doc = json!({"value": {"spaces": [{"id": "s", "name": "tool", "tabs": [
            {"id": "t", "root": {"content": {"terminal": "t1"}}},
        ]}]}});
        let peer = input(&seen("y", Some("x-peer")));
        peer.state.set_doc("x", doc.at("value"));
        let direct = input(&Seen {
            keepd: false,
            known: false,
            ..seen("x", None)
        });
        let state = direct.state.clone();
        let view = HubView::derive(vec![peer, direct]);
        let t = &view.threads[0];
        assert_eq!(t.session.conn_id, "x");
        assert_eq!(t.space_name.as_deref(), Some("tool"));
        assert!(t.session.tabs.is_empty());

        state.set_doc("x", doc.at("value"));
        let peer = input(&seen("y", Some("x-peer")));
        let direct = MachineInput {
            conn_id: "x".into(),
            label: "x".into(),
            online: true,
            keepd: false,
            state,
        };
        let view = HubView::derive(vec![peer, direct]);
        assert_eq!(view.threads[0].session.tabs[0].address, "t1");
    }

    #[test]
    fn a_spinning_terminal_title_is_no_change() {
        let state = state();
        let title = |t: &str| {
            state.play(
                json!([{"address": "t1", "title": t}]).to_string(),
                HashMap::from([("core".into(), json!({"spaces": [{"id": "s", "tabs": [
                    {"id": "t", "root": {"content": {"terminal": "t1"}}},
                ]}]}).to_string())]),
                json!({"local_core_id": "core", "machines": [{"core_id": "core", "sessions": {"t": {"id": "t"}}}]})
                    .to_string(),
            );
        };
        let derive = |previous| {
            let machine = MachineInput {
                conn_id: "c".into(),
                label: "Mine".into(),
                online: true,
                keepd: true,
                state: state.clone(),
            };
            derive_hub(previous, vec![machine])
        };
        title("⠋ Fix login");
        let first = derive(None).unwrap();
        title("⠙ Fix login");
        assert!(derive(Some(first.clone())).is_none());
        title("⠙ Fix logout");
        assert!(derive(Some(first)).is_some());
    }

    #[test]
    fn chosen_machine_colors_stay_and_the_rest_differ() {
        let ids: Vec<String> = ["a", "b", "c"].map(String::from).into();
        let colors = machine_color_indices(
            ids.clone(),
            HashMap::from([("b".into(), 1), ("c".into(), 9)]),
            3,
        );
        assert_eq!(colors["b"], 1);
        let distinct: std::collections::HashSet<_> = colors.values().collect();
        assert_eq!(distinct.len(), 3);
        // "a".hashCode() is 97.
        assert_eq!(
            machine_color_indices(vec!["a".into()], HashMap::new(), 7)["a"],
            97 % 7
        );
    }

    // --- alerts ---

    fn listed(cores: &[&str], threads: &[(&str, &str, Value)]) -> Arc<HubView> {
        let threads = threads
            .iter()
            .map(|(id, core, extra)| {
                let mut v = json!({"id": id});
                v.as_object_mut()
                    .unwrap()
                    .extend(extra.as_object().unwrap().clone());
                let conn = format!("conn-{core}");
                let route = Route {
                    core_id: core,
                    peer_alias: None,
                    conn_id: &conn,
                    machine_name: core,
                };
                parse_thread(&v, &route).unwrap().0
            })
            .collect();
        let route = |core: &&str| CoreRoute {
            core_id: core.to_string(),
            conn_id: format!("conn-{core}"),
            peer_alias: None,
            machine_name: core.to_string(),
            available: true,
        };
        Arc::new(HubView {
            threads,
            cores: cores.iter().map(route).collect(),
            conn_ids: cores.iter().map(|c| format!("conn-{c}")).collect(),
            ..Default::default()
        })
    }
    fn asking() -> Value {
        json!({"primaryAttention": {"kind": "pending_approval", "urgencyRank": 6, "elevatesInActive": true}})
    }
    fn kinds(t: &AlertTracker, view: Arc<HubView>) -> Vec<(String, AlertKind)> {
        let alerts = t.update(view, true, None, true);
        alerts
            .into_iter()
            .map(|a| (a.session_key, a.kind))
            .collect()
    }
    fn needs(key: &str) -> (String, AlertKind) {
        (key.into(), AlertKind::NeedsYou)
    }

    // Guards: C3, I2
    #[test]
    fn a_new_thread_that_already_needs_you_alerts_once() {
        let t = AlertTracker::new();
        assert_eq!(kinds(&t, listed(&["a"], &[])), []);
        let first = ("first", "a", asking());
        assert_eq!(
            kinds(&t, listed(&["a"], std::slice::from_ref(&first))),
            [needs("a/first")]
        );
        let both = [
            first,
            ("second", "a", asking()),
            ("done", "a", json!({"lastTurn": 3})),
        ];
        assert_eq!(kinds(&t, listed(&["a"], &both)), [needs("a/second")]);
        assert_eq!(kinds(&t, listed(&["a"], &both)), []);
    }

    // Guards: C3, I2
    #[test]
    fn what_a_machine_already_had_does_not_alert() {
        let t = AlertTracker::new();
        let (a, b) = (("t", "a", asking()), ("t", "b", asking()));
        let away = ("while-removed", "b", asking());
        assert_eq!(kinds(&t, listed(&[], &[])), []);
        assert_eq!(kinds(&t, listed(&["a"], std::slice::from_ref(&a))), []);
        assert_eq!(kinds(&t, listed(&["a", "b"], &[a.clone(), b.clone()])), []);
        assert_eq!(kinds(&t, listed(&["a"], std::slice::from_ref(&a))), []);
        assert_eq!(
            kinds(
                &t,
                listed(&["a", "b"], &[a.clone(), b.clone(), away.clone()])
            ),
            []
        );
        let new = ("new", "b", asking());
        assert_eq!(
            kinds(&t, listed(&["a", "b"], &[a, b, away, new])),
            [needs("b/new")]
        );
    }

    // Guards: C3
    #[test]
    fn a_finished_turn_alerts_and_an_answer_takes_the_alert_back() {
        let t = AlertTracker::new();
        let one = |extra: Value| listed(&["a"], &[("t", "a", extra)]);
        kinds(&t, one(json!({"lastTurn": 1})));
        assert_eq!(
            kinds(&t, one(json!({"lastTurn": 2}))),
            [("a/t".into(), AlertKind::Finished)]
        );
        assert_eq!(
            kinds(&t, one(json!({"lastTurn": 3, "shelf": "settled"}))),
            []
        );
        assert_eq!(kinds(&t, one(asking())), [needs("a/t")]);
        assert_eq!(
            kinds(&t, one(json!({}))),
            [("a/t".into(), AlertKind::Clear)]
        );
        // On screen, or without permission, nothing new is shown.
        assert!(t.update(one(asking()), true, None, false).is_empty());
        let on_screen = t.update(one(asking()), true, Some("a/t".into()), true);
        assert_eq!(on_screen[0].kind, AlertKind::Clear);
    }
}
