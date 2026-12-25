//! What a new thread starts with: where it can run, and what the user chose there last.

use std::cmp::Reverse;
use std::collections::{BTreeSet, HashMap, HashSet};

use crate::commands::ThreadMode;
use crate::list::ThreadList;
use crate::model::{Thread, fold_case, utf16};
use crate::projects::{Project, SCRATCH_PROJECT_KEY, UnifiedProject, comparison_path, git_at};

/// One start of a thread. The app stores the list that `remember_launch` returns and hands it back.
#[derive(uniffi::Record, Clone, Debug, PartialEq, Eq)]
pub struct Launch {
    pub core_id: String,
    /// Empty without a project.
    pub folder: String,
    pub agent: String,
    pub mode: ThreadMode,
    /// Milliseconds since 1970. Tells two starts with the same choices apart.
    pub started_at: i64,
}

/// A folder of a project on one machine, with the choices to offer there first.
#[derive(uniffi::Record, Clone, Debug, PartialEq)]
pub struct LaunchPlace {
    pub core_id: String,
    pub machine_name: String,
    /// Empty without a project.
    pub folder: String,
    /// Tells the folder apart from others of the same name; None when nothing else has it.
    pub hint: Option<String>,
    /// The machine can be reached now.
    pub available: bool,
    /// None when nothing was started yet, here or elsewhere. See `launch_agent`.
    pub agent: Option<String>,
    pub mode: ThreadMode,
    pub can_worktree: bool,
}

#[derive(uniffi::Record, Clone, Debug, PartialEq)]
pub struct LaunchTarget {
    /// The key of the `UnifiedProject`.
    pub key: String,
    pub name: String,
    pub is_scratch: bool,
    pub updated_at: i64,
    /// Never empty for a project. The one to use first leads.
    pub places: Vec<LaunchPlace>,
    /// Open threads, in the order of the by-project view.
    pub threads: Vec<String>,
}

#[derive(uniffi::Record, Clone, Debug, PartialEq)]
pub struct LaunchTargets {
    /// Most recently used first.
    pub recent: Vec<LaunchTarget>,
    /// The other projects, by name.
    pub others: Vec<LaunchTarget>,
    /// Starting without a project.
    pub scratch: LaunchTarget,
}

/// Where the sheet opens.
#[derive(uniffi::Record, Clone, Debug, PartialEq, Eq)]
pub struct LaunchStart {
    pub key: String,
    /// None for the first place of the target.
    pub core_id: Option<String>,
}

const RECENT_PROJECTS: usize = 5;

/// `launches` with `launch` as the latest; each place is listed once.
#[uniffi::export]
pub fn remember_launch(launches: Vec<Launch>, launch: Launch) -> Vec<Launch> {
    let at = spot(&launch.core_id, &launch.folder);
    let others = launches.into_iter();
    let others = others.filter(|l| spot(&l.core_id, &l.folder) != at);
    std::iter::once(launch.clone()).chain(others).collect()
}

/// Forget `launch`, whose thread was taken back, and restore what `before` had for its place. A later start there stays.
#[uniffi::export]
pub fn undo_launch(launches: Vec<Launch>, launch: Launch, before: Vec<Launch>) -> Vec<Launch> {
    let mut list = launches;
    let Some(at) = list.iter().position(|l| *l == launch) else {
        return list;
    };
    list.remove(at);
    let place = spot(&launch.core_id, &launch.folder);
    let earlier = before
        .into_iter()
        .find(|l| spot(&l.core_id, &l.folder) == place);
    if let Some(earlier) = earlier {
        let older = |l: &Launch| l.started_at < earlier.started_at;
        let at = list.iter().position(older).unwrap_or(list.len());
        list.insert(at, earlier);
    }
    list
}

/// One folder of a target.
#[derive(uniffi::Record, Clone, Debug, PartialEq, Eq, Hash)]
pub struct LaunchSpot {
    pub key: String,
    pub core_id: String,
    pub folder: String,
}

/// The wished folder of `target`, or else its first one on that machine, or else its first one.
#[uniffi::export]
pub fn launch_spot(
    target: LaunchTarget,
    core_id: Option<String>,
    folder: Option<String>,
) -> Option<LaunchSpot> {
    let on_core = |p: &&LaunchPlace| core_id.as_ref() == Some(&p.core_id);
    let exact = |p: &&LaunchPlace| on_core(p) && folder.as_ref() == Some(&p.folder);
    let places = &target.places;
    let place = places.iter().find(exact);
    let place = place.or_else(|| places.iter().find(on_core));
    place.or(places.first()).map(|p| LaunchSpot {
        key: target.key.clone(),
        core_id: p.core_id.clone(),
        folder: p.folder.clone(),
    })
}

/// What a search selects: the selection while it is among the matches, or else the first match that can start.
#[uniffi::export]
pub fn launch_match(found: Vec<LaunchTarget>, selected: Option<LaunchSpot>) -> Option<LaunchSpot> {
    let kept = selected.filter(|s| found.iter().any(|t| t.key == s.key));
    kept.or_else(|| {
        let first = found
            .into_iter()
            .find(|t| t.places.iter().any(|p| p.available))?;
        launch_spot(first, None, None)
    })
}

/// The agent to suggest among those a machine has.
#[uniffi::export]
pub fn launch_agent(wanted: Option<String>, agents: Vec<String>) -> Option<String> {
    wanted
        .filter(|w| agents.contains(w))
        .or_else(|| agents.iter().find(|a| *a == "claude").cloned())
        .or_else(|| agents.into_iter().next())
}

/// (core, folder), equal for paths that name the same folder.
type Spot = (String, String);

fn spot(core: &str, folder: &str) -> Spot {
    (core.to_owned(), comparison_path(folder.trim()))
}

/// What all targets are built from.
struct Known<'a> {
    launches: &'a [Launch],
    /// Where in `launches` a place is; the last start is first.
    ranks: HashMap<Spot, usize>,
    /// (project key, core) -> the thread used last.
    latest: HashMap<(&'a str, &'a str), &'a Thread>,
    /// Project key -> open threads.
    open: HashMap<&'a str, Vec<String>>,
}

/// `folder` cut down to its last part and the parts that tell it from each of `others`: `.../client-a/.../repo`.
fn distinct_path(folder: &str, others: &[&str]) -> String {
    let split = |path: &str| -> Vec<String> {
        path.split(['/', '\\'])
            .filter(|p| !p.is_empty())
            .map(str::to_owned)
            .collect()
    };
    let parts = split(folder);
    if parts.is_empty() {
        return folder.to_owned();
    }
    let last = parts.len() - 1;
    let mut shown = BTreeSet::from([last]);
    for other in others {
        let other = split(other);
        let pairs = parts.iter().rev().zip(other.iter().rev());
        let same = pairs.take_while(|(a, b)| a == b).count();
        shown.insert(last.saturating_sub(same));
    }
    let separator = if folder.contains('/') { "/" } else { "\\" };
    let mut text = String::new();
    let mut next = 0;
    for index in shown {
        if index > next {
            if next > 0 {
                text += separator;
            }
            text += "…";
        }
        if index > 0 || folder.starts_with(separator) {
            text += separator;
        }
        text += &parts[index];
        next = index + 1;
    }
    text
}

#[uniffi::export]
impl ThreadList {
    /// Every project a thread can start in. `launches` is what `remember_launch` returned. `recent`: the keys of
    /// an earlier answer, which then stay the recent ones in that order, so that no row moves under the finger.
    pub fn launch_targets(&self, launches: Vec<Launch>, recent: Vec<String>) -> LaunchTargets {
        let known = self.known(&launches);
        let mut projects: Vec<_> = self.catalog.projects.iter().collect();
        let kept: Vec<&String> = recent
            .iter()
            .filter_map(|k| self.catalog.current(k))
            .collect();
        let place = |p: &UnifiedProject| kept.iter().position(|k| **k == p.key);
        projects.sort_by_key(|p| (place(p).unwrap_or(usize::MAX), Reverse(p.updated_at)));
        let count = if kept.is_empty() {
            RECENT_PROJECTS
        } else {
            kept.len()
        };
        let mut targets: Vec<LaunchTarget> = projects
            .into_iter()
            .filter(|p| !p.is_scratch)
            .map(|p| self.target(p, &known))
            .filter(|t| !t.places.is_empty())
            .collect();
        hint_same_names(&mut targets);
        let mut others = targets.split_off(targets.len().min(count));
        others.sort_by_cached_key(|t| utf16(&t.name.to_lowercase()));
        LaunchTargets {
            recent: targets,
            others,
            scratch: self.scratch(&known),
        }
    }

    /// The project and machine of the open thread, or else of the last start that can run now, or else the
    /// project used last.
    pub fn launch_start(&self, launches: Vec<Launch>, open: Option<String>) -> LaunchStart {
        let open = open.and_then(|key| {
            let t = self.view.threads.iter().find(|t| t.session.key == key)?;
            let project = self.catalog.key_by_session.get(&key)?;
            let core_id = t.session.core_id.clone();
            self.is_available(&core_id).then(|| LaunchStart {
                key: project.clone(),
                core_id: Some(core_id),
            })
        });
        let last = || {
            let owners: HashMap<Spot, &String> = self
                .catalog
                .projects
                .iter()
                .flat_map(|p| p.bindings.iter().map(move |b| (b, &p.key)))
                .map(|(b, key)| (spot(&b.core_id, &b.folder), key))
                .collect();
            launches.iter().find_map(|l| {
                let key = if l.mode == ThreadMode::Scratch {
                    SCRATCH_PROJECT_KEY
                } else {
                    owners.get(&spot(&l.core_id, &l.folder))?
                };
                self.is_available(&l.core_id).then(|| LaunchStart {
                    key: key.to_owned(),
                    core_id: Some(l.core_id.clone()),
                })
            })
        };
        let recent = || {
            let targets = self.launch_targets(launches.clone(), vec![]);
            let mut all = targets.recent.into_iter().chain(targets.others);
            let key = all.find(|t| t.places[0].available)?.key;
            Some(LaunchStart { key, core_id: None })
        };
        open.or_else(last).or_else(recent).unwrap_or(LaunchStart {
            key: SCRATCH_PROJECT_KEY.to_owned(),
            core_id: None,
        })
    }

    /// Keys of the projects that match: names that begin with `query` first, then the most recently used.
    pub fn search_projects(&self, query: String) -> Vec<String> {
        let query = fold_case(query.trim());
        let mut found: Vec<_> = self
            .catalog
            .projects
            .iter()
            .filter(|p| !p.is_scratch)
            .filter_map(|p| {
                let name = fold_case(&p.name);
                let slug = p.remote_slug.as_deref().map(fold_case);
                let hit = name.contains(&query) || slug.is_some_and(|s| s.contains(&query));
                hit.then(|| ((!name.starts_with(&query), Reverse(p.updated_at)), &p.key))
            })
            .collect();
        found.sort_by_key(|(rank, _)| *rank);
        found.into_iter().map(|(_, key)| key.clone()).collect()
    }
}

impl ThreadList {
    fn is_available(&self, core: &str) -> bool {
        let mut cores = self.view.cores.iter();
        cores.any(|c| c.available && c.core_id == core)
    }

    fn known<'a>(&'a self, launches: &'a [Launch]) -> Known<'a> {
        let spots = launches.iter().map(|l| spot(&l.core_id, &l.folder));
        let mut open: HashMap<&str, Vec<String>> = HashMap::new();
        for key in self.buckets(vec![], false).by_project {
            if let Some(project) = self.catalog.key_by_session.get(&key) {
                open.entry(project).or_default().push(key);
            }
        }
        let mut latest: HashMap<_, &Thread> = HashMap::new();
        for t in &self.view.threads {
            if let Some(project) = self.catalog.key_by_session.get(&t.session.key) {
                let used = latest
                    .entry((project.as_str(), t.session.core_id.as_str()))
                    .or_insert(t);
                if t.session.last_activity_at > used.session.last_activity_at {
                    *used = t;
                }
            }
        }
        Known {
            launches,
            latest,
            ranks: spots.enumerate().map(|(rank, spot)| (spot, rank)).collect(),
            open,
        }
    }

    fn target(&self, p: &UnifiedProject, known: &Known) -> LaunchTarget {
        let usable = p.bindings.iter().filter(|b| !b.folder.trim().is_empty());
        LaunchTarget {
            key: p.key.clone(),
            name: p.name.clone(),
            is_scratch: false,
            updated_at: p.updated_at,
            places: sorted(usable.map(|b| self.place(&p.key, b, known)).collect()),
            threads: known.open.get(p.key.as_str()).cloned().unwrap_or_default(),
        }
    }

    fn place(&self, project: &str, b: &Project, known: &Known) -> (Rank, LaunchPlace) {
        let rank = known.ranks.get(&spot(&b.core_id, &b.folder)).copied();
        // A folder that git has not been asked about yet may be a repository.
        let can_worktree = git_at(self.view.git.get(&b.core_id), Some(&b.folder))
            .is_none_or(|g| g.is_git || g.common_dir.is_some());
        let mode = match rank.map(|r| known.launches[r].mode) {
            _ if !can_worktree => ThreadMode::Local,
            Some(ThreadMode::Local) => ThreadMode::Local,
            _ => ThreadMode::Worktree,
        };
        let latest = known.latest.get(&(project, b.core_id.as_str())).copied();
        let place = LaunchPlace {
            core_id: b.core_id.clone(),
            machine_name: b.machine_name.clone(),
            folder: b.folder.clone(),
            hint: None,
            available: self.is_available(&b.core_id),
            agent: agent_for(rank, known.launches, latest),
            mode,
            can_worktree,
        };
        (order(rank, latest), place)
    }

    fn scratch(&self, known: &Known) -> LaunchTarget {
        let mut seen = HashSet::new();
        let cores = self.view.cores.iter().filter(|c| seen.insert(&c.core_id));
        let places = cores.map(|c| {
            let rank = known.ranks.get(&spot(&c.core_id, "")).copied();
            let latest = known
                .latest
                .get(&(SCRATCH_PROJECT_KEY, c.core_id.as_str()))
                .copied();
            let place = LaunchPlace {
                core_id: c.core_id.clone(),
                machine_name: c.machine_name.clone(),
                folder: String::new(),
                hint: None,
                available: c.available,
                agent: agent_for(rank, known.launches, latest),
                mode: ThreadMode::Scratch,
                can_worktree: false,
            };
            (order(rank, latest), place)
        });
        LaunchTarget {
            key: SCRATCH_PROJECT_KEY.to_owned(),
            name: String::new(),
            is_scratch: true,
            updated_at: 0,
            places: sorted(places.collect()),
            threads: known
                .open
                .get(SCRATCH_PROJECT_KEY)
                .cloned()
                .unwrap_or_default(),
        }
    }
}

/// The remembered agent, or the one of the latest thread there, or the one started last anywhere.
fn agent_for(rank: Option<usize>, launches: &[Launch], latest: Option<&Thread>) -> Option<String> {
    rank.map(|r| launches[r].agent.clone())
        .or_else(|| latest?.session.agent.clone())
        .or_else(|| launches.first().map(|l| l.agent.clone()))
}

type Rank = (usize, Reverse<i64>);

/// The place started last comes first, and then the one whose threads were used last.
fn order(rank: Option<usize>, latest: Option<&Thread>) -> Rank {
    let used = latest.map_or(0, |t| t.session.last_activity_at);
    (rank.unwrap_or(usize::MAX), Reverse(used))
}

/// Places that can be reached first, then by rank.
fn sorted(mut places: Vec<(Rank, LaunchPlace)>) -> Vec<LaunchPlace> {
    places.sort_by_key(|(rank, p)| (!p.available, *rank));
    places.into_iter().map(|(_, p)| p).collect()
}

/// Projects of one name show what differs in their paths, and so do two folders of one project on one machine.
fn hint_same_names(targets: &mut [LaunchTarget]) {
    struct Folder {
        key: String,
        core: String,
        path: String,
    }
    let mut by_name: HashMap<String, Vec<Folder>> = HashMap::new();
    for t in targets.iter() {
        let folders = t.places.iter().map(|p| Folder {
            key: t.key.clone(),
            core: p.core_id.clone(),
            path: p.folder.clone(),
        });
        by_name
            .entry(t.name.to_lowercase())
            .or_default()
            .extend(folders);
    }
    for t in targets {
        let same_name = &by_name[&t.name.to_lowercase()];
        for p in &mut t.places {
            let others: Vec<&str> = same_name
                .iter()
                // Equal paths on two machines are told apart by the machine.
                .filter(|f| f.path != p.folder && (f.key != t.key || f.core == p.core_id))
                .map(|f| f.path.as_str())
                .collect();
            if !others.is_empty() {
                p.hint = Some(distinct_path(&p.folder, &others));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::hub::{CoreRoute, HubView};
    use crate::list::ListWording;
    use crate::model::GitInfo;
    use crate::model::tests::thread;
    use crate::projects::ProjectGrouping;
    use serde_json::json;
    use std::sync::Arc;

    fn project(name: &str, core: &str, folder: &str, updated_at: i64) -> Project {
        Project {
            key: format!("{core}:{folder}"),
            name: name.into(),
            folder: folder.into(),
            color: None,
            core_id: core.into(),
            conn_id: core.into(),
            peer_alias: None,
            machine_name: core.into(),
            is_scratch: false,
            registered: true,
            custom_name: false,
            custom_color: false,
            favicon_path: None,
            updated_at,
        }
    }

    /// `app` is one repository on `mac` and `dev`; `notes` is a plain folder on `mac`. `online`: the machines up.
    fn view(online: &[&str]) -> HubView {
        let core = |id: &str| CoreRoute {
            core_id: id.into(),
            conn_id: id.into(),
            peer_alias: None,
            machine_name: id.into(),
            available: online.contains(&id),
        };
        let mut view = HubView {
            projects: vec![
                project("app", "mac", "/src/app", 3),
                project("app", "dev", "/home/app", 2),
                project("notes", "mac", "/src/notes", 1),
            ],
            cores: vec![core("mac"), core("dev")],
            ..Default::default()
        };
        for (core, folder, git) in [
            ("mac", "/src/app", true),
            ("dev", "/home/app", true),
            ("mac", "/src/notes", false),
        ] {
            let info = GitInfo {
                is_git: git,
                repo_identity: git.then(|| "github.com/me/app".into()),
                ..GitInfo::parse(&json!({}), folder)
            };
            let known = view.git.entry(core.into()).or_default();
            known.insert(folder.into(), info);
        }
        view
    }

    fn on_dev(v: serde_json::Value) -> crate::model::Thread {
        let mut t = thread(v);
        t.session.core_id = "dev".into();
        t.session.key = format!("dev/{}", t.session.tab_id);
        t
    }

    fn list(view: HubView) -> Arc<ThreadList> {
        ThreadList::new(
            Arc::new(view),
            ProjectGrouping::Repository,
            ListWording::default(),
        )
    }

    fn launch(core: &str, folder: &str, agent: &str, mode: ThreadMode) -> Launch {
        Launch {
            core_id: core.into(),
            folder: folder.into(),
            agent: agent.into(),
            mode,
            started_at: 0,
        }
    }

    fn find<'a>(targets: &'a LaunchTargets, name: &str) -> &'a LaunchTarget {
        let mut all = targets.recent.iter().chain(&targets.others);
        all.find(|t| t.name == name).unwrap()
    }

    // Guards: L8
    #[test]
    fn every_project_and_machine_keeps_its_own_settings() {
        let launches = [
            launch("dev", "/home/app", "codex", ThreadMode::Worktree),
            launch("mac", "", "shell", ThreadMode::Scratch),
            launch("mac", "/src/app", "pi", ThreadMode::Worktree),
            // The last start of a place replaces the earlier one, however its path is written.
            launch("mac", "/src/app/", "claude", ThreadMode::Local),
        ];
        let launches = launches.into_iter().fold(vec![], remember_launch);
        assert_eq!(launches.len(), 3);
        let list = list(view(&["mac", "dev"]));
        let targets = list.launch_targets(launches, vec![]);
        let shown = |t: &LaunchTarget| -> Vec<_> {
            let places = t.places.iter();
            places
                .map(|p| (p.core_id.clone(), p.agent.clone().unwrap(), p.mode))
                .collect()
        };
        assert_eq!(
            shown(find(&targets, "app")),
            [
                ("mac".into(), "claude".into(), ThreadMode::Local),
                ("dev".into(), "codex".into(), ThreadMode::Worktree),
            ]
        );
        assert_eq!(
            shown(&targets.scratch)[0],
            ("mac".into(), "shell".into(), ThreadMode::Scratch)
        );
    }

    // Guards: L8
    #[test]
    fn a_project_opens_on_the_machine_of_its_last_start_that_is_up() {
        let launches = vec![launch("dev", "/home/app", "codex", ThreadMode::Local)];
        let first = |online: &[&str]| {
            let targets = list(view(online)).launch_targets(launches.clone(), vec![]);
            let place = find(&targets, "app").places[0].clone();
            (place.core_id, place.available)
        };
        assert_eq!(first(&["mac", "dev"]), ("dev".into(), true));
        assert_eq!(first(&["mac"]), ("mac".into(), true));
        assert_eq!(first(&[]), ("dev".into(), false));
    }

    #[test]
    fn a_new_place_takes_the_agent_of_its_threads_and_then_of_the_last_start() {
        let mut view = view(&["mac", "dev"]);
        let mut t = on_dev(json!({"id": "t", "liveAgent": "pi", "lastActivityAt": 1}));
        t.space_folder = Some("/home/app".into());
        view.threads.push(t);
        let launches = vec![launch("mac", "", "codex", ThreadMode::Scratch)];
        let targets = list(view).launch_targets(launches, vec![]);
        let app = find(&targets, "app");
        assert_eq!(app.places[0].core_id, "dev", "where it was used last");
        let agent = |core: &str| {
            let place = app.places.iter().find(|p| p.core_id == core).unwrap();
            place.agent.clone().unwrap()
        };
        assert_eq!((agent("dev"), agent("mac")), ("pi".into(), "codex".into()));
        assert_eq!(app.threads, ["dev/t"]);
        // Only a folder known to be no repository cannot have worktrees.
        let notes = &find(&targets, "notes").places[0];
        assert_eq!((notes.mode, notes.can_worktree), (ThreadMode::Local, false));
        assert_eq!(app.places[0].mode, ThreadMode::Worktree);
    }

    #[test]
    fn the_suggested_agent_is_one_the_machine_has() {
        let agent = |wanted: Option<&str>, has: &[&str]| {
            let has = has.iter().map(|a| a.to_string()).collect();
            launch_agent(wanted.map(Into::into), has)
        };
        assert_eq!(agent(Some("pi"), &["claude", "pi"]).unwrap(), "pi");
        assert_eq!(agent(Some("pi"), &["codex", "claude"]).unwrap(), "claude");
        assert_eq!(agent(None, &["codex", "shell"]).unwrap(), "codex");
        assert_eq!(agent(None, &[]), None);
    }

    #[test]
    fn the_sheet_opens_at_the_open_thread_then_the_last_start_then_the_last_use() {
        let mut both = view(&["mac", "dev"]);
        let mut t = on_dev(json!({"id": "t"}));
        t.space_folder = Some("/home/app".into());
        both.threads.push(t.clone());
        let both = list(both);
        let start = |list: &ThreadList, launches: &[Launch], open: Option<&str>| {
            let start = list.launch_start(launches.to_vec(), open.map(Into::into));
            let name = list.projects().into_iter().find(|p| p.key == start.key);
            (name.map(|p| p.name).unwrap_or_default(), start.core_id)
        };
        let notes = [
            launch("dev", "/gone", "pi", ThreadMode::Local),
            launch("mac", "/src/notes", "pi", ThreadMode::Local),
        ];
        let at = |name: &str, core: Option<&str>| (name.to_owned(), core.map(str::to_owned));
        assert_eq!(start(&both, &notes, Some("dev/t")), at("app", Some("dev")));
        assert_eq!(start(&both, &notes, None), at("notes", Some("mac")));
        assert_eq!(start(&both, &[], None), at("app", None));
        // The machine of the open thread is down.
        let mut mac = view(&["mac"]);
        mac.threads.push(t);
        assert_eq!(
            start(&list(mac), &notes, Some("dev/t")),
            at("notes", Some("mac"))
        );
        let none = list(view(&[])).launch_start(vec![], None);
        assert_eq!(none.key, SCRATCH_PROJECT_KEY);
    }

    #[test]
    fn search_puts_names_that_begin_with_the_query_first() {
        let mut view = view(&["mac"]);
        view.projects
            .push(project("my-app", "mac", "/src/my-app", 9));
        let list = list(view);
        let names = |query: &str| -> Vec<String> {
            let found = list.search_projects(query.into()).into_iter();
            let projects = list.projects();
            let name = |key| projects.iter().find(|p| p.key == key).unwrap().name.clone();
            found.map(name).collect()
        };
        assert_eq!(names(" APP "), ["app", "my-app"]);
        assert_eq!(names("zzz"), Vec::<String>::new());
    }

    #[test]
    fn the_recent_projects_stay_in_place_while_the_sheet_is_open() {
        let names = |t: &[LaunchTarget]| t.iter().map(|t| t.name.clone()).collect::<Vec<_>>();
        let on_mac = || {
            let mut view = view(&["mac"]);
            view.projects.retain(|p| p.core_id == "mac");
            view
        };
        let shown = list(on_mac()).launch_targets(vec![], vec![]).recent;
        assert_eq!(names(&shown), ["app", "notes"]);
        let mut now = on_mac();
        now.projects[1].updated_at = 9;
        now.projects.push(project("new", "mac", "/src/new", 10));
        let keys = shown.into_iter().map(|t| t.key).collect();
        let targets = list(now).launch_targets(vec![], keys);
        assert_eq!(names(&targets.recent), ["app", "notes"]);
        assert_eq!(names(&targets.others), ["new"]);
    }

    #[test]
    fn folders_of_one_name_show_what_differs() {
        let view = HubView {
            projects: vec![
                project("tool", "mac", "/work/tool", 4),
                project("tool", "dev", "/work/tool", 3),
                project("repo", "mac", "/work/client-a/repo", 2),
                project("repo", "mac", "/work/client-b/repo", 1),
                project("other", "mac", "/work/other", 0),
            ],
            ..view(&["mac"])
        };
        let targets = list(view).launch_targets(vec![], vec![]);
        let hints: Vec<_> = targets
            .recent
            .iter()
            .map(|t| t.places[0].hint.clone())
            .collect();
        assert_eq!(
            hints,
            [
                None,
                None,
                Some("…/client-a/repo".into()),
                Some("…/client-b/repo".into()),
                None
            ]
        );
        assert_eq!(distinct_path("/a/x/y/repo", &["/b/x/y/repo"]), "/a/…/repo");
        assert_eq!(distinct_path(r"C:\a\repo", &[r"C:\b\repo"]), r"…\a\repo");
    }

    // Guards: W9
    #[test]
    fn taking_a_start_back_restores_only_its_own_place() {
        let at = |folder: &str, agent: &str, started_at| Launch {
            started_at,
            ..launch("mac", folder, agent, ThreadMode::Local)
        };
        let before = vec![at("/b", "pi", 3), at("/a", "pi", 2), at("/c", "pi", 1)];
        let mistake = at("/a", "codex", 4);
        let after = remember_launch(before.clone(), mistake.clone());
        assert_eq!(
            undo_launch(after.clone(), mistake.clone(), before.clone()),
            before
        );
        // Another place was used meanwhile.
        let other = remember_launch(after.clone(), at("/d", "pi", 5));
        let mut expect = vec![at("/d", "pi", 5)];
        expect.extend(before.clone());
        assert_eq!(undo_launch(other, mistake.clone(), before.clone()), expect);
        // The same place was used again, with the same choices.
        let again = remember_launch(after, at("/a", "codex", 6));
        assert_eq!(undo_launch(again.clone(), mistake, before), again);
    }

    #[test]
    fn a_search_keeps_the_selection_or_takes_the_first_match_that_can_start() {
        let targets = list(view(&["dev"])).launch_targets(vec![], vec![]);
        let app = find(&targets, "app").clone();
        let notes = find(&targets, "notes").clone();
        let kept = launch_spot(app.clone(), Some("mac".into()), None).unwrap();
        assert_eq!(kept.folder, "/src/app");
        assert_eq!(
            launch_match(vec![notes.clone(), app.clone()], Some(kept.clone())),
            Some(kept)
        );
        let first = launch_match(vec![notes.clone(), app], None).unwrap();
        assert_eq!(first.core_id, "dev");
        assert_eq!(launch_match(vec![notes], None), None);
    }
}
