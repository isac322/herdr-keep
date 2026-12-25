//! The thread list: shelves, order, search and numbering, as on desktop
//! (protocol/session_list.golden.json).

use std::cmp::Reverse;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use crate::hub::HubView;
use crate::model::{Shelf, Thread, ThreadMark, fold_case, utf16};
use crate::projects::{Catalog, ProjectGrouping, UnifiedProject, build_catalog};
use crate::titles::agent_name;

/// The app's words, in its language, for what has no name of its own.
#[derive(uniffi::Record, Clone, Debug, Default)]
pub struct ListWording {
    pub no_project: String,
    pub project: String,
    pub shell: String,
    pub untitled: String,
    pub new_shell: String,
    /// `{agent}` stands for the agent's name.
    pub new_agent_session: String,
}

/// The texts of one thread's row.
#[derive(uniffi::Record, Clone, Debug, PartialEq)]
pub struct ThreadRow {
    pub session_key: String,
    pub project_key: Option<String>,
    pub project_name: String,
    pub title: String,
    pub agent_name: String,
    /// Tells apart threads that show the same project mark.
    pub number: Option<i32>,
}

const RECENT_THREADS: usize = 3;

/// Session keys of each shelf, in order.
#[derive(uniffi::Record, Clone, Debug, Default)]
pub struct ThreadBuckets {
    /// Every thread below, in workspace order.
    pub all: Vec<String>,
    pub pinned: Vec<String>,
    pub active: Vec<String>,
    pub working: Vec<String>,
    pub snoozed: Vec<String>,
    pub settled: Vec<String>,
    /// Pinned, active and working threads in the one order that the by-project view uses.
    pub by_project: Vec<String>,
    /// The threads that need you: pinned first, then by urgency.
    pub waiting: Vec<String>,
    /// A few open threads to go on with that don't need you, most recently used first.
    pub recent: Vec<String>,
    /// How many threads wait for attention: pinned, active, and working ones that ask.
    pub focus_count: i32,
}

#[derive(uniffi::Object)]
pub struct ThreadList {
    pub(crate) view: Arc<HubView>,
    pub(crate) catalog: Catalog,
    /// Parallel to `view.threads`.
    rows: Vec<ThreadRow>,
}

/// Most recent first. `last_activity_at` advances on completed turns, not on output.
fn recency(t: &Thread, by_created: bool) -> Reverse<i64> {
    Reverse(if by_created {
        t.created_at
    } else {
        t.session.last_activity_at
    })
}

/// Most urgent first, then most recent. Ties keep the workspace order.
fn urgency(t: &Thread, by_created: bool) -> (Reverse<i32>, Reverse<i64>) {
    (Reverse(t.urgency), recency(t, by_created))
}

fn keys(threads: &[&Thread]) -> Vec<String> {
    threads.iter().map(|t| t.session.key.clone()).collect()
}

fn filled(s: &str) -> Option<&str> {
    Some(s).filter(|s| !s.trim().is_empty())
}

fn row(t: &Thread, project: Option<&UnifiedProject>, words: &ListWording) -> ThreadRow {
    let s = &t.session;
    let agent = agent_name(s.agent.as_deref()).unwrap_or_else(|| words.shell.clone());
    let title = t.display_title.clone().unwrap_or_else(|| {
        if t.manual_title {
            words.untitled.clone()
        } else if matches!(s.agent.as_deref(), None | Some("shell")) {
            words.new_shell.clone()
        } else {
            words.new_agent_session.replace("{agent}", &agent)
        }
    });
    let project_name = if s.is_scratch {
        &words.no_project
    } else {
        project
            .and_then(|p| filled(&p.name))
            .or_else(|| t.space_name.as_deref().and_then(filled))
            .unwrap_or(&words.project)
    };
    ThreadRow {
        session_key: s.key.clone(),
        project_key: project.map(|p| p.key.clone()),
        project_name: project_name.to_owned(),
        title,
        agent_name: agent,
        number: None,
    }
}

/// Number threads with the same mark by age, whatever their activity, filter or shelf.
fn number(threads: &[Thread], rows: &mut [ThreadRow]) {
    let mut groups: HashMap<Option<String>, Vec<usize>> = HashMap::new();
    for (i, t) in threads.iter().enumerate() {
        if t.session.shelf != Shelf::Archived {
            let mark = (!t.session.is_scratch).then(|| rows[i].project_name.to_lowercase());
            groups.entry(mark).or_default().push(i);
        }
    }
    for mut group in groups.into_values().filter(|g| g.len() > 1) {
        group.sort_by_cached_key(|&i| (threads[i].created_at, utf16(&threads[i].session.key)));
        for (n, i) in group.into_iter().enumerate() {
            rows[i].number = Some(n as i32 + 1);
        }
    }
}

#[uniffi::export]
impl ThreadList {
    #[uniffi::constructor]
    pub fn new(view: Arc<HubView>, grouping: ProjectGrouping, wording: ListWording) -> Arc<Self> {
        let catalog = build_catalog(&view.threads, &view.projects, &view.git, grouping);
        let by_key: HashMap<_, _> = catalog.projects.iter().map(|p| (&p.key, p)).collect();
        let mut rows: Vec<_> = view
            .threads
            .iter()
            .map(|t| {
                let project = catalog.key_by_session.get(&t.session.key);
                row(t, project.and_then(|k| by_key.get(k).copied()), &wording)
            })
            .collect();
        number(&view.threads, &mut rows);
        Arc::new(ThreadList {
            view,
            catalog,
            rows,
        })
    }

    /// One row for each thread of `HubView.sessions`, in the same order.
    pub fn rows(&self) -> Vec<ThreadRow> {
        self.rows.clone()
    }

    /// Archived threads, last archived first.
    pub fn archived(&self) -> Vec<String> {
        let mut archived: Vec<&Thread> = self.on(Shelf::Archived).collect();
        archived.sort_by_key(|t| Reverse(t.session.archived_at.unwrap_or(0)));
        keys(&archived)
    }

    pub fn projects(&self) -> Vec<UnifiedProject> {
        self.catalog.projects.clone()
    }

    /// Project keys, most recently used first, as the by-project view lists them.
    pub fn recent_projects(&self) -> Vec<String> {
        let mut projects: Vec<_> = self.catalog.projects.iter().collect();
        projects.sort_by_key(|p| Reverse(p.updated_at));
        projects.into_iter().map(|p| p.key.clone()).collect()
    }

    /// The project a saved filter means now, also if it was saved under an earlier key.
    pub fn resolve_project(&self, key: String) -> String {
        self.catalog.aliases.get(&key).cloned().unwrap_or(key)
    }

    /// `hidden`: threads that are being deleted.
    pub fn buckets(&self, hidden: Vec<String>, by_created: bool) -> ThreadBuckets {
        let hidden: HashSet<String> = hidden.into_iter().collect();
        let (mut all, mut pinned, mut active, mut working, mut snoozed, mut settled) =
            (vec![], vec![], vec![], vec![], vec![], vec![]);
        for t in &self.view.threads {
            let s = &t.session;
            if s.shelf == Shelf::Archived || hidden.contains(&s.key) {
                continue;
            }
            all.push(t);
            match s.shelf {
                Shelf::Pinned => pinned.push(t),
                // As on desktop, a working thread stays here while its helper needs an answer;
                // its row and the shelf show that.
                Shelf::Active if s.working => working.push(t),
                Shelf::Active => active.push(t),
                Shelf::Snoozed => snoozed.push(t),
                Shelf::Settled => settled.push(t),
                Shelf::Archived => {}
            }
        }
        pinned.sort_by_key(|t| Reverse(t.pinned_at));
        active.sort_by_key(|t| urgency(t, by_created));
        working.sort_by_key(|t| recency(t, by_created));
        snoozed.sort_by_key(|t| t.session.snoozed_until.unwrap_or(0));
        settled.sort_by_key(|t| Reverse(t.session.settled_at));
        let mut by_project = [&pinned[..], &active, &working].concat();
        by_project.sort_by_key(|t| urgency(t, by_created));
        let asks = |t: &&Thread| t.session.mark.needs_you();
        let asking = working.iter().copied().filter(|t| asks(t)).count();
        let mut waiting: Vec<_> = [&active[..], &working].concat();
        waiting.sort_by_key(|t| Reverse(t.attention_rank));
        let waiting: Vec<_> = pinned
            .iter()
            .chain(&waiting)
            .copied()
            .filter(asks)
            .collect();
        let mut recent: Vec<_> = pinned
            .iter()
            .chain(&active)
            .copied()
            .filter(|t| !asks(t))
            .collect();
        recent.sort_by_key(|t| Reverse(t.session.last_activity_at));
        recent.truncate(RECENT_THREADS);
        ThreadBuckets {
            waiting: keys(&waiting),
            recent: keys(&recent),
            focus_count: (pinned.len() + active.len() + asking) as i32,
            all: keys(&all),
            pinned: keys(&pinned),
            active: keys(&active),
            working: keys(&working),
            snoozed: keys(&snoozed),
            settled: keys(&settled),
            by_project: keys(&by_project),
        }
    }

    /// Every match on any shelf except the archive, most recent first.
    pub fn search(&self, query: String, by_created: bool) -> Vec<String> {
        let query = fold_case(&query);
        let mut found: Vec<&Thread> = self
            .view
            .threads
            .iter()
            .zip(&self.rows)
            .filter(|(t, r)| {
                let s = &t.session;
                let texts = [
                    Some(&r.title),
                    Some(&r.project_name),
                    s.branch.as_ref(),
                    Some(&r.agent_name),
                    s.agent.as_ref(),
                    Some(&s.machine_name),
                ];
                s.shelf != Shelf::Archived
                    && texts
                        .into_iter()
                        .flatten()
                        .any(|t| fold_case(t).contains(&query))
            })
            .map(|(t, _)| t)
            .collect();
        found.sort_by_key(|t| recency(t, by_created));
        keys(&found)
    }

    /// The mark of the most urgent of these threads, if it needs you. The first of equals counts.
    pub fn urgent_mark(&self, session_keys: Vec<String>) -> Option<ThreadMark> {
        let threads = self.view.threads.iter();
        let by_key: HashMap<_, _> = threads.map(|t| (&t.session.key, t)).collect();
        let shown = session_keys.iter().filter_map(|k| by_key.get(k));
        let most = shown.min_by_key(|t| Reverse(t.attention_rank))?;
        Some(most.session.mark).filter(|m| m.needs_you())
    }
}

impl ThreadList {
    fn on(&self, shelf: Shelf) -> impl Iterator<Item = &Thread> {
        self.view
            .threads
            .iter()
            .filter(move |t| t.session.shelf == shelf)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{GitInfo, Json, Route, parse_thread};
    use serde_json::{Value, json};

    fn golden() -> Value {
        serde_json::from_str(include_str!("../../../protocol/session_list.golden.json")).unwrap()
    }

    fn thread(view: &Value, core: &str) -> Thread {
        let mut view = view.clone();
        if let Some(kind) = view.text("attention") {
            let rank = match kind.as_str() {
                "pending_approval" => 6,
                "awaiting_input" => 5,
                "failed" => 4,
                "woke" => 3,
                _ => 2,
            };
            view["primaryAttention"] =
                json!({"kind": kind, "urgencyRank": rank, "elevatesInActive": true});
        }
        let route = Route {
            core_id: core,
            peer_alias: None,
            conn_id: core,
            machine_name: core,
        };
        let mut t = parse_thread(&view, &route).unwrap().0;
        t.display_title = view.text("title");
        t.session.branch = view.text("branch");
        t
    }

    fn list(view: HubView, mode: &str) -> Arc<ThreadList> {
        let mode = crate::projects::project_grouping(mode.into());
        ThreadList::new(Arc::new(view), mode, ListWording::default())
    }
    fn local(threads: &[Value]) -> Arc<ThreadList> {
        let threads = threads.iter().map(|v| thread(v, "local")).collect();
        list(
            HubView {
                threads,
                ..Default::default()
            },
            "repository",
        )
    }
    fn ids(keys: &[String]) -> Vec<&str> {
        keys.iter().map(|k| k.split_once('/').unwrap().1).collect()
    }
    fn texts(v: &Value) -> Vec<&str> {
        v.as_array()
            .into_iter()
            .flatten()
            .map(|s| s.as_str().unwrap())
            .collect()
    }

    // Threads are grouped and ordered as on desktop: the desktop sidebar checks the same file.
    // Guards: S1, W5, I3
    #[test]
    fn shelves_match_desktop() {
        for case in golden().list("shelves") {
            let by_created = case.at("settings").at("sidebarThreadSortOrder") == "created_at";
            let b = local(case.list("threads")).buckets(vec![], by_created);
            for (shelf, keys) in [
                ("pinned", &b.pinned),
                ("active", &b.active),
                ("working", &b.working),
                ("snoozed", &b.snoozed),
                ("settled", &b.settled),
            ] {
                assert_eq!(
                    ids(keys),
                    texts(case.at("expect").at(shelf)),
                    "{}: {shelf}",
                    case.at("name")
                );
            }
        }
    }

    // Guards: W5, I3
    #[test]
    fn search_matches_desktop() {
        for case in golden().list("search") {
            let found = local(case.list("threads")).search(case.text("query").unwrap(), false);
            assert_eq!(ids(&found), texts(case.at("expect")), "{}", case.at("name"));
        }
    }

    // Guards: W5, I3
    #[test]
    fn projects_match_desktop() {
        for case in golden().list("projects") {
            let mut view = HubView::default();
            let core = |space: &Value| space.text("machine").unwrap_or_else(|| "local".into());
            for v in case.list("threads") {
                let space = case
                    .list("spaces")
                    .iter()
                    .find(|s| s.at("id") == v.at("space"))
                    .unwrap();
                let mut t = thread(v, &core(space));
                let folder = space.text("folder").unwrap();
                t.space_id = space.text("id");
                t.space_name = folder.rsplit('/').next().map(Into::into);
                t.space_folder = Some(folder);
                view.threads.push(t);
            }
            for space in case
                .list("spaces")
                .iter()
                .filter(|s| s.at("git").is_object())
            {
                let folder = space.text("folder").unwrap();
                let git = GitInfo {
                    is_git: true,
                    ..GitInfo::parse(space.at("git"), &folder)
                };
                view.git.entry(core(space)).or_default().insert(folder, git);
            }
            let list = list(view, case.at("mode").as_str().unwrap());
            let order = list.buckets(vec![], false).by_project;
            let shown: Vec<Vec<&str>> = list
                .recent_projects()
                .iter()
                .map(|project| {
                    let own = |k: &&String| list.catalog.key_by_session.get(*k) == Some(project);
                    order
                        .iter()
                        .filter(own)
                        .map(|k| k.split_once('/').unwrap().1)
                        .collect()
                })
                .collect();
            let expect: Vec<_> = case.list("expect").iter().map(texts).collect();
            assert_eq!(shown, expect, "{}", case.at("name"));
        }
    }

    // Guards: I2, I3
    #[test]
    fn a_working_thread_stays_in_working_and_shows_what_its_helper_needs() {
        let list = local(&[
            json!({"id": "unread", "unread": true, "isWorkingEffective": true}),
            json!({"id": "asks", "isWorkingEffective": true, "attention": "pending_approval"}),
            json!({"id": "failed", "attention": "failed"}),
            json!({"id": "gone", "unread": true}),
        ]);
        let b = list.buckets(vec!["local/gone".into()], false);
        assert_eq!(ids(&b.active), ["failed"]);
        assert_eq!(ids(&b.working), ["unread", "asks"]);
        assert_eq!(b.focus_count, 2);
        assert_eq!(list.urgent_mark(b.working), Some(ThreadMark::Approval));
        assert_eq!(list.urgent_mark(vec!["local/unread".into()]), None);
    }

    #[test]
    fn the_first_of_equally_urgent_threads_marks_the_shelf() {
        let asks = |id: &str, kind: &str, last: i64| {
            json!({"id": id, "isWorkingEffective": true, "lastActivityAt": last,
                "primaryAttention": {"kind": kind, "elevatesInActive": true}})
        };
        let list = local(&[asks("a", "failed", 1), asks("b", "awaiting_input", 2)]);
        let working = list.buckets(vec![], false).working;
        assert_eq!(ids(&working), ["b", "a"]);
        assert_eq!(list.urgent_mark(working), Some(ThreadMark::Input));
    }

    #[test]
    fn a_rank_without_a_reason_lifts_nothing() {
        let b = local(&[
            json!({"id": "odd", "lastActivityAt": 1, "primaryAttention": {"urgencyRank": 9, "elevatesInActive": true}}),
            json!({"id": "new", "lastActivityAt": 2}),
        ]);
        assert_eq!(ids(&b.buckets(vec![], false).active), ["new", "odd"]);
    }

    // Guards: W7, S1
    #[test]
    fn what_needs_you_comes_first_and_the_rest_by_recent_use() {
        let list = local(&[
            json!({"id": "idle", "lastActivityAt": 1}),
            json!({"id": "plan", "attention": "plan_ready"}),
            json!({"id": "helper", "attention": "pending_approval", "isWorkingEffective": true}),
            json!({"id": "input", "attention": "awaiting_input"}),
            json!({"id": "pinned", "attention": "plan_ready", "shelf": "pinned"}),
            json!({"id": "busy", "isWorkingEffective": true, "lastActivityAt": 9}),
            json!({"id": "asleep", "attention": "failed", "shelf": "snoozed", "lastActivityAt": 9}),
            json!({"id": "kept", "shelf": "pinned", "lastActivityAt": 3}),
            json!({"id": "a", "lastActivityAt": 4}),
            json!({"id": "b", "lastActivityAt": 2}),
        ]);
        let b = list.buckets(vec![], false);
        assert_eq!(ids(&b.waiting), ["pinned", "helper", "input", "plan"]);
        assert_eq!(ids(&b.recent), ["a", "kept", "b"]);
        let left = list.buckets(vec!["local/pinned".into(), "local/a".into()], false);
        assert_eq!(ids(&left.waiting), ["helper", "input", "plan"]);
        assert_eq!(ids(&left.recent), ["kept", "b", "idle"]);
    }

    #[test]
    fn search_ignores_case_letter_by_letter() {
        let list = local(&[json!({"id": "t", "title": "İstanbul ΣΑΣ Straße"})]);
        for query in ["istanbul", "ISTANBUL", "σας", "STRAßE"] {
            assert_eq!(list.search(query.into(), false).len(), 1, "{query}");
        }
        assert!(list.search("ankara".into(), false).is_empty());
    }

    #[test]
    fn output_does_not_reorder_threads() {
        let with = |updated: [i64; 2]| {
            let b = local(&[
                json!({"id": "old", "lastActivityAt": 1, "updatedAt": updated[0]}),
                json!({"id": "new", "lastActivityAt": 2, "updatedAt": updated[1]}),
            ]);
            b.buckets(vec![], false).active
        };
        assert_eq!(ids(&with([1, 2])), ["new", "old"]);
        assert_eq!(with([1, 2]), with([9, 2]));
    }

    #[test]
    fn numbers_follow_age_and_not_activity() {
        let named = |id: &str, project: &str, created: i64, last: i64| {
            let mut t = thread(
                &json!({"id": id, "createdAt": created, "lastActivityAt": last}),
                "a",
            );
            t.space_name = Some(project.into());
            t.space_folder = Some(format!("/{id}"));
            t
        };
        let numbers = |threads: Vec<Thread>| {
            let list = list(
                HubView {
                    threads,
                    ..Default::default()
                },
                "separate",
            );
            let numbered = |r: ThreadRow| Some((r.session_key, r.number?));
            list.rows()
                .into_iter()
                .filter_map(numbered)
                .collect::<HashMap<_, _>>()
        };
        let expected = HashMap::from([("a/first".to_string(), 1), ("a/second".to_string(), 2)]);
        let (first, other) = (named("first", "Keep", 1, 1), named("other", "Tools", 0, 0));
        assert_eq!(
            numbers(vec![
                named("second", "keep", 2, 0),
                other.clone(),
                first.clone()
            ]),
            expected
        );
        assert_eq!(
            numbers(vec![first, named("second", "keep", 2, 9), other]),
            expected
        );
    }

    #[test]
    fn the_archive_is_sorted_by_when_it_was_archived() {
        let list = local(&[
            json!({"id": "older", "shelf": "archived", "archivedAt": 9, "settledAt": 11, "lastActivityAt": 99}),
            json!({"id": "live"}),
            json!({"id": "recent", "shelf": "archived", "archivedAt": 10, "settledAt": 4}),
        ]);
        assert_eq!(ids(&list.archived()), ["recent", "older"]);
    }

    #[test]
    fn a_thread_without_a_title_is_named_in_the_apps_words() {
        let words = ListWording {
            untitled: "Untitled!".into(),
            new_shell: "New shell".into(),
            new_agent_session: "New {agent} session".into(),
            ..Default::default()
        };
        let title = |v: Value| row(&thread(&v, "a"), None, &words).title;
        assert_eq!(title(json!({"id": "t"})), "New shell");
        assert_eq!(
            title(json!({"id": "t", "liveAgent": "claude"})),
            "New Claude Code session"
        );
        assert_eq!(
            title(json!({"id": "t", "titleSource": "manual"})),
            "Untitled!"
        );
    }
}
