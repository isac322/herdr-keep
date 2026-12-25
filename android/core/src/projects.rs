//! Which project a thread belongs to, grouped across worktrees and machines as on desktop.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use regex::Regex;

use crate::launch::{Spot, spot};
use crate::model::{GitInfo, Shelf, Thread, fold_case, utf16};

pub(crate) const SCRATCH_PROJECT_KEY: &str = "__no_project__";

/// core id → comparison path → git facts.
pub(crate) type GitByCore = HashMap<String, HashMap<String, GitInfo>>;

/// A project's folder on one machine.
#[derive(uniffi::Record, Clone, Debug, PartialEq)]
pub struct Project {
    pub key: String,
    pub name: String,
    pub folder: String,
    /// ARGB.
    pub color: Option<u32>,
    pub core_id: String,
    pub conn_id: String,
    pub peer_alias: Option<String>,
    pub machine_name: String,
    pub is_scratch: bool,
    /// The daemon has this project saved; otherwise it is only known from its threads.
    pub registered: bool,
    pub custom_name: bool,
    pub custom_color: bool,
    pub favicon_path: Option<String>,
    pub updated_at: i64,
}

#[derive(uniffi::Record, Clone, Debug, PartialEq, Eq, Hash)]
pub struct ProjectFavicon {
    pub core_id: String,
    pub path: String,
}

/// One project on all its machines.
#[derive(uniffi::Record, Clone, Debug, PartialEq)]
pub struct UnifiedProject {
    pub key: String,
    pub name: String,
    pub is_scratch: bool,
    pub bindings: Vec<Project>,
    pub remote_slug: Option<String>,
    pub color: Option<u32>,
    pub favicon: Option<ProjectFavicon>,
    pub updated_at: i64,
}

#[derive(uniffi::Enum, Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProjectGrouping {
    /// Worktrees join their repository, and machines join by remote.
    Repository,
    /// Machines join by remote; each worktree is a project.
    RepositoryPath,
    /// Every space is its own project.
    Separate,
}

/// The settings value of desktop Keep, `sidebarProjectGroupingMode`.
#[uniffi::export]
pub fn project_grouping(setting: String) -> ProjectGrouping {
    match setting.as_str() {
        "separate" => ProjectGrouping::Separate,
        "repository" => ProjectGrouping::Repository,
        _ => ProjectGrouping::RepositoryPath,
    }
}

fn is_drive(path: &str) -> bool {
    path.as_bytes().get(1) == Some(&b':')
}

/// Paths that name the same folder compare equal; Windows paths ignore case.
pub(crate) fn comparison_path(path: &str) -> String {
    let slashed = path.replace('\\', "/");
    let clean = slashed.trim_end_matches('/');
    if clean.is_empty() {
        return if path.is_empty() { "" } else { "/" }.into();
    }
    if is_drive(clean) {
        clean.to_lowercase()
    } else {
        clean.to_owned()
    }
}

const SEPARATORS: [char; 2] = ['/', '\\'];

/// The last part of a path.
#[uniffi::export]
pub fn folder_name(path: String) -> String {
    let leaf = folder_leaf(&path);
    if leaf.is_empty() {
        path.clone()
    } else {
        leaf.to_owned()
    }
}

pub(crate) fn folder_leaf(path: &str) -> &str {
    let path = path.trim_end_matches(SEPARATORS);
    path.rsplit(SEPARATORS).next().unwrap_or(path)
}

/// The folder above; None at the root of a file system or share.
#[uniffi::export]
pub fn parent_folder(folder: String) -> Option<String> {
    let path = folder.trim_end_matches(SEPARATORS);
    let end = path.rfind(SEPARATORS)?;
    // A UNC share is its own root; the server name above it is not a directory.
    if path.starts_with("\\\\") && !path[2..end.max(2)].contains(SEPARATORS) {
        return None;
    }
    Some(match end {
        0 => path[..1].to_owned(),
        2 if is_drive(path) => path[..3].to_owned(),
        _ => path[..end].to_owned(),
    })
}

#[uniffi::export]
pub fn same_folder(first: String, second: String) -> bool {
    let (a, b) = (first.replace('\\', "/"), second.replace('\\', "/"));
    let (a, b) = (a.trim_end_matches('/'), b.trim_end_matches('/'));
    a == b || is_drive(a) && is_drive(b) && fold_case(a) == fold_case(b)
}

pub(crate) fn git_at<'a>(
    git: Option<&'a HashMap<String, GitInfo>>,
    path: Option<&str>,
) -> Option<&'a GitInfo> {
    git?.get(&comparison_path(path.filter(|p| !p.trim().is_empty())?))
}

const HOME: &str = r"(?:[a-z]:)?/(?:Users|home|var/home)/[^/]+|/root";
static HOME_FOLDER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!(r"(?i)^(?:{HOME})\z")).unwrap());
static HOME_PREFIX: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!(r"(?i)^({HOME})(?:/|\z)")).unwrap());
static SCRATCH_SEGMENT: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?:^|/)\.(?:herdr|keep)/scratch(?:/|\z)").unwrap());

/// Whether a thread in `path` belongs to no project.
pub(crate) fn is_scratch_folder(
    path: Option<&str>,
    configured: Option<&str>,
    git: Option<&GitInfo>,
) -> bool {
    let norm = comparison_path(path.unwrap_or_default());
    if SCRATCH_SEGMENT.is_match(&norm) {
        return true;
    }
    if HOME_FOLDER.is_match(&norm) && git.is_none_or(|g| !g.is_git && g.common_dir.is_none()) {
        return true;
    }
    let Some(configured) = configured.filter(|c| !c.trim().is_empty()) else {
        return false;
    };
    let mut prefix = comparison_path(configured);
    if let Some(rest) = prefix.strip_prefix("~/") {
        let Some(home) = HOME_PREFIX.captures(&norm) else {
            return false;
        };
        prefix = format!("{}/{rest}", &home[1]);
    }
    norm.strip_prefix(&prefix)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

#[derive(Clone)]
struct Candidate<'a> {
    local_key: String,
    binding: Project,
    git: Option<&'a GitInfo>,
}

struct Bindings<'a> {
    by_core: HashMap<&'a str, Vec<&'a Project>>,
    git: &'a GitByCore,
    mode: ProjectGrouping,
}

impl<'a> Bindings<'a> {
    fn local_key(
        &self,
        core: &str,
        root: &str,
        git: Option<&GitInfo>,
        space: Option<&str>,
    ) -> String {
        let common = git.and_then(|g| g.common_dir.as_deref());
        match (self.mode, space, common) {
            (ProjectGrouping::Separate, Some(space), _) => format!("space:{core}:{space}"),
            (ProjectGrouping::Repository, _, Some(common)) => {
                format!("repo:{core}:{}", comparison_path(common))
            }
            _ => format!("path:{core}:{}", comparison_path(root)),
        }
    }

    fn for_thread(&self, t: &Thread) -> Option<Candidate<'a>> {
        let s = &t.session;
        let binding = |key: &str, name: String, folder: String| Project {
            key: key.into(),
            name,
            folder,
            color: None,
            core_id: s.core_id.clone(),
            conn_id: s.conn_id.clone(),
            peer_alias: s.peer_alias.clone(),
            machine_name: s.machine_name.clone(),
            is_scratch: s.is_scratch,
            registered: false,
            custom_name: false,
            custom_color: false,
            favicon_path: None,
            updated_at: 0,
        };
        if s.is_scratch {
            return Some(Candidate {
                local_key: SCRATCH_PROJECT_KEY.into(),
                binding: binding(SCRATCH_PROJECT_KEY, String::new(), String::new()),
                git: None,
            });
        }
        let repository = self.mode == ProjectGrouping::Repository;
        let git = self.git.get(&s.core_id);
        let filled = |s: &'_ Option<String>| s.clone().filter(|s| !s.trim().is_empty());
        let folder = filled(&t.space_folder).or_else(|| t.cwd.clone());
        let info = git_at(git, folder.as_deref()).or_else(|| git_at(git, t.cwd.as_deref()));
        let canonical = info.and_then(|i| i.canonical_cwd.clone());
        let root = info
            .and_then(|i| i.root.clone())
            .or_else(|| canonical.clone())
            .or_else(|| folder.clone());
        let place = canonical.or_else(|| folder.clone());
        let exact = comparison_path(place.as_deref().unwrap_or_default());
        let root_path = comparison_path(root.as_deref().unwrap_or_default());
        let common = info
            .and_then(|i| i.common_dir.as_deref())
            .map(comparison_path);
        // A checkout can have several paths, but an unrelated parent directory or a matching
        // display name does not make it the same project.
        let eligible = self
            .by_core
            .get(s.core_id.as_str())
            .map_or(&[][..], Vec::as_slice);
        let registered = eligible
            .iter()
            .find(|p| comparison_path(&p.folder) == exact)
            .or_else(|| {
                eligible.iter().find(|p| {
                    let gi = git_at(git, Some(&p.folder));
                    let own = gi
                        .and_then(|g| g.canonical_cwd.as_deref())
                        .unwrap_or(&p.folder);
                    comparison_path(own) == exact
                        || comparison_path(&p.folder) == root_path
                        || repository
                            && common.is_some()
                            && common
                                == gi
                                    .and_then(|g| g.common_dir.as_deref())
                                    .map(comparison_path)
                })
            });
        let main_root = info
            .and_then(|i| i.common_dir.as_deref())
            .filter(|_| repository)
            .and_then(|c| c.strip_suffix("/.git"));
        let place = match self.mode {
            ProjectGrouping::Separate => place,
            ProjectGrouping::Repository => main_root.map(str::to_owned).or_else(|| root.clone()),
            ProjectGrouping::RepositoryPath => root.clone(),
        }
        .or_else(|| registered.map(|p| p.folder.clone()))
        .unwrap_or_default();
        let space = t.space_id.as_deref().unwrap_or(&s.tab_id);
        let id = self.local_key(
            &s.core_id,
            root.as_deref().unwrap_or(space),
            info,
            Some(space),
        );
        let name = registered
            .filter(|p| p.custom_name)
            .map(|p| p.name.clone())
            .or_else(|| {
                let main = main_root.filter(|_| info.is_some_and(|i| i.is_worktree))?;
                Some(folder_leaf(main).to_owned())
            })
            .or_else(|| filled(&t.space_name))
            .or_else(|| registered.map(|p| p.name.clone()))
            .unwrap_or_else(|| folder_leaf(&place).to_owned());
        if place.trim().is_empty() && name.trim().is_empty() {
            return None;
        }
        let binding = match registered {
            Some(p) => Project {
                folder: place,
                name,
                ..(**p).clone()
            },
            None => binding(&id, name, place),
        };
        let git = info.or_else(|| registered.and_then(|p| git_at(git, Some(&p.folder))));
        Some(Candidate {
            local_key: id,
            binding,
            git,
        })
    }

    fn for_registered(&self, p: &Project) -> Candidate<'a> {
        let git = git_at(self.git.get(&p.core_id), Some(&p.folder));
        let local_key = if self.mode == ProjectGrouping::Separate {
            format!("project:{}:{}", p.core_id, p.key)
        } else {
            let root = git.and_then(|g| g.root.as_deref().or(g.canonical_cwd.as_deref()));
            self.local_key(&p.core_id, root.unwrap_or(&p.folder), git, None)
        };
        Candidate {
            local_key,
            binding: p.clone(),
            git,
        }
    }
}

#[derive(Default)]
pub(crate) struct Catalog {
    pub projects: Vec<UnifiedProject>,
    pub key_by_session: HashMap<String, String>,
    /// The folder of the project that a thread belongs to, not that of its worktree.
    pub spot_by_session: HashMap<String, Spot>,
    /// Keys a project had before it was grouped, for saved filters.
    pub aliases: HashMap<String, String>,
}

impl Catalog {
    /// The key a project has now, given one it had before; None when it is gone.
    pub(crate) fn current<'a>(&'a self, key: &'a String) -> Option<&'a String> {
        let key = self.aliases.get(key).unwrap_or(key);
        self.projects.iter().map(|p| &p.key).find(|k| *k == key)
    }
}

#[derive(Default)]
struct Groups<'a> {
    list: Vec<(String, Vec<Candidate<'a>>)>,
    aliases: HashMap<String, String>,
    /// (core id, key) of the saved projects that a thread uses.
    used: HashSet<(String, String)>,
}

impl<'a> Groups<'a> {
    fn add(&mut self, c: Candidate<'a>, id: String) {
        self.aliases.insert(c.local_key.clone(), id.clone());
        let b = &c.binding;
        if b.registered {
            self.used.insert((b.core_id.clone(), b.key.clone()));
            self.aliases
                .entry(format!("project:{}:{}", b.core_id, b.key))
                .or_insert_with(|| id.clone());
        }
        let at = self.list.iter().position(|(k, _)| *k == id);
        let at = at.unwrap_or_else(|| {
            self.list.push((id, Vec::new()));
            self.list.len() - 1
        });
        let entries = &mut self.list[at].1;
        let known = entries.iter_mut().find(|e| {
            e.binding.core_id == b.core_id
                && comparison_path(&e.binding.folder) == comparison_path(&b.folder)
        });
        match known {
            None => entries.push(c),
            Some(known) if !known.binding.registered && b.registered => *known = c,
            Some(_) => {}
        }
    }
}

/// Desktop's grouping, with core ids (never names or aliases) as the checkout namespace.
pub(crate) fn build_catalog(
    threads: &[Thread],
    projects: &[Project],
    git: &GitByCore,
    mode: ProjectGrouping,
) -> Catalog {
    let mut by_core: HashMap<&str, Vec<&Project>> = HashMap::new();
    for p in projects {
        by_core.entry(&p.core_id).or_default().push(p);
    }
    let resolver = Bindings { by_core, git, mode };
    let id_of = |c: &Candidate| match c.git.and_then(|g| g.repo_identity.as_ref()) {
        Some(remote) if mode != ProjectGrouping::Separate => format!("remote:{remote}"),
        _ => c.local_key.clone(),
    };
    let mut groups = Groups::default();
    let mut catalog = Catalog::default();
    let mut activity: HashMap<String, i64> = HashMap::new();
    let live = |t: &&Thread| t.session.shelf != Shelf::Archived;
    for t in threads.iter().filter(live) {
        let Some(c) = resolver.for_thread(t) else {
            continue;
        };
        let id = id_of(&c);
        catalog
            .key_by_session
            .insert(t.session.key.clone(), id.clone());
        let at = spot(&c.binding.core_id, &c.binding.folder);
        catalog.spot_by_session.insert(t.session.key.clone(), at);
        let last = match t.session.last_activity_at {
            0 => t.updated_at,
            at => at,
        };
        let known = activity.entry(id.clone()).or_default();
        *known = last.max(*known);
        groups.add(c, id);
    }
    for p in projects {
        if !groups.used.contains(&(p.core_id.clone(), p.key.clone())) {
            let c = resolver.for_registered(p);
            let id = id_of(&c);
            groups.add(c, id);
        }
    }
    for t in threads.iter().filter(|t| !live(t)) {
        if let Some(c) = resolver.for_thread(t) {
            catalog
                .key_by_session
                .insert(t.session.key.clone(), id_of(&c));
        }
    }
    catalog.aliases = groups.aliases;
    catalog.projects = groups
        .list
        .into_iter()
        .map(|(key, mut group)| {
            group.sort_by_cached_key(|c| {
                let b = &c.binding;
                (
                    b.peer_alias.is_some(),
                    utf16(&b.machine_name.to_lowercase()),
                    utf16(&b.folder),
                )
            });
            let remote_slug = group.iter().find_map(|c| c.git?.remote_slug.clone());
            let bindings: Vec<Project> = group.into_iter().map(|c| c.binding).collect();
            let named = bindings
                .iter()
                .find(|b| b.custom_name)
                .unwrap_or(&bindings[0]);
            let latest = bindings.iter().map(|b| b.updated_at).max().unwrap_or(0);
            UnifiedProject {
                name: named.name.clone(),
                is_scratch: key == SCRATCH_PROJECT_KEY,
                remote_slug,
                color: bindings
                    .iter()
                    .find(|b| b.custom_color && b.color.is_some())
                    .and_then(|b| b.color)
                    .or_else(|| bindings.iter().find_map(|b| b.color)),
                favicon: bindings.iter().find_map(|b| {
                    Some(ProjectFavicon {
                        core_id: b.core_id.clone(),
                        path: b.favicon_path.clone()?,
                    })
                }),
                updated_at: latest.max(activity.get(&key).copied().unwrap_or(0)),
                bindings,
                key,
            }
        })
        .collect();
    catalog
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::tests::thread;
    use serde_json::json;

    fn checkout(id: &str, core: &str, folder: &str) -> Project {
        Project {
            key: id.into(),
            name: id.into(),
            folder: folder.into(),
            color: None,
            core_id: core.into(),
            conn_id: core.into(),
            peer_alias: None,
            machine_name: "Test host".into(),
            is_scratch: false,
            registered: true,
            custom_name: false,
            custom_color: false,
            favicon_path: None,
            updated_at: 0,
        }
    }
    fn git(folder: &str, remote: Option<&str>, common: &str) -> GitInfo {
        GitInfo {
            cwd: folder.into(),
            canonical_cwd: Some(folder.into()),
            root: Some(folder.into()),
            common_dir: Some(common.into()),
            branch: Some("main".into()),
            is_git: true,
            is_worktree: false,
            repo_identity: remote.map(Into::into),
            remote_slug: remote.map(Into::into),
        }
    }
    fn live(id: &str, core: &str, folder: &str) -> Thread {
        let mut t = thread(json!({"id": id}));
        t.session.key = format!("{core}/{id}");
        t.session.core_id = core.into();
        t.space_folder = Some(folder.into());
        t.space_id = Some("shared-id".into());
        t
    }

    #[test]
    fn a_registered_project_without_threads_is_listed() {
        let empty = checkout("empty", "a", "/test/empty");
        let c = build_catalog(
            &[],
            std::slice::from_ref(&empty),
            &GitByCore::new(),
            ProjectGrouping::Repository,
        );
        assert_eq!(c.projects.len(), 1);
        assert_eq!(c.projects[0].bindings, [empty]);
        assert_eq!(c.aliases["project:a:empty"], c.projects[0].key);
        assert!(c.key_by_session.is_empty());
    }

    #[test]
    fn machines_join_by_remote_except_when_separate() {
        let remote = Some("example.test/team/tool");
        let places = [
            ("ra", "a", "/test/alpha", remote),
            ("rb", "b", "/test/beta", remote),
            ("rc", "c", "/test/alpha", None),
        ];
        let projects = places.map(|(id, core, folder, _)| checkout(id, core, folder));
        let threads = places.map(|(id, core, folder, _)| live(id, core, folder));
        let git: GitByCore = places
            .iter()
            .map(|(_, core, folder, remote)| {
                let info = git(folder, *remote, &format!("{folder}/.git"));
                (
                    core.to_string(),
                    HashMap::from([(folder.to_string(), info)]),
                )
            })
            .collect();
        for mode in [ProjectGrouping::Repository, ProjectGrouping::RepositoryPath] {
            let c = build_catalog(&threads, &projects, &git, mode);
            assert_eq!(c.projects.len(), 2, "{mode:?}");
            assert_eq!(c.key_by_session["a/ra"], c.key_by_session["b/rb"]);
            let merged = c
                .projects
                .iter()
                .find(|p| p.key == c.key_by_session["a/ra"])
                .unwrap();
            let cores: Vec<_> = merged.bindings.iter().map(|b| b.core_id.as_str()).collect();
            assert_eq!(cores, ["a", "b"]);
        }
        let c = build_catalog(&threads, &projects, &git, ProjectGrouping::Separate);
        assert_eq!(c.projects.len(), 3);
        assert_eq!(c.key_by_session.values().collect::<HashSet<_>>().len(), 3);
    }

    #[test]
    fn worktrees_join_their_repository_only_in_repository_mode() {
        let (main, tree) = ("/test/main", "/test/checkout");
        let common = "/test/main/.git";
        let worktree = GitInfo {
            is_worktree: true,
            ..git(tree, None, common)
        };
        let git: GitByCore = HashMap::from([(
            "a".into(),
            HashMap::from([
                (main.into(), git(main, None, common)),
                (tree.into(), worktree),
            ]),
        )]);
        let threads = [live("one", "a", main), live("two", "a", tree)];
        let c = build_catalog(&threads, &[], &git, ProjectGrouping::Repository);
        assert_eq!(c.projects.len(), 1);
        let folders: Vec<_> = c.projects[0]
            .bindings
            .iter()
            .map(|b| b.folder.as_str())
            .collect();
        assert_eq!(folders, [main]);
        let c = build_catalog(&threads, &[], &git, ProjectGrouping::RepositoryPath);
        assert_eq!(c.projects.len(), 2);
    }

    #[test]
    fn spaces_without_a_folder_stay_apart() {
        let space = |id: &str| {
            let mut t = live(id, "a", "");
            t.space_folder = None;
            t.space_id = Some(id.into());
            t.space_name = Some(id.into());
            t
        };
        let threads = [space("one"), space("two")];
        let c = build_catalog(
            &threads,
            &[],
            &GitByCore::new(),
            ProjectGrouping::Repository,
        );
        assert_eq!(c.key_by_session["a/one"], "path:a:one");
        assert_eq!(c.key_by_session["a/two"], "path:a:two");
    }

    #[test]
    fn the_parent_of_a_root_is_not_a_folder() {
        let parent = |p: &str| parent_folder(p.into());
        assert_eq!(parent("/repo/").as_deref(), Some("/"));
        assert_eq!(parent("/"), None);
        assert_eq!(parent("/home/user").as_deref(), Some("/home"));
        assert_eq!(parent("D:\\repo\\").as_deref(), Some("D:\\"));
        assert_eq!(parent("D:\\"), None);
        assert_eq!(
            parent("\\\\server\\share\\repo").as_deref(),
            Some("\\\\server\\share")
        );
        assert_eq!(parent("\\\\server\\share\\"), None);
    }

    #[test]
    fn folders_match_exactly_except_for_case_on_windows() {
        let same = |a: &str, b: &str| same_folder(a.into(), b.into());
        assert!(same("/home/user/my project", "/home/user/my project/"));
        assert!(!same("/home/user/Repo", "/home/user/repo"));
        assert!(same("D:\\Projects\\My Repo\\", "d:/projects/my repo"));
        assert!(!same("/home/user/repo", "/home/user/another/repo"));
        assert!(!same("/home/user/repo", "/home/user/repo/subfolder"));
    }

    #[test]
    fn home_and_the_scratch_folders_belong_to_no_project() {
        let scratch = |path: &str, base: Option<&str>| is_scratch_folder(Some(path), base, None);
        assert!(scratch("/home/me", None));
        assert!(scratch("/home/me/.keep/scratch/x", None));
        assert!(scratch("/home/me/tmp/x", Some("~/tmp")));
        assert!(!scratch("/home/me/tmpx", Some("~/tmp")));
        assert!(!scratch("/home/me/work", None));
        let repo = git("/home/me", None, "/home/me/.git");
        assert!(!is_scratch_folder(Some("/home/me"), None, Some(&repo)));
    }
}
