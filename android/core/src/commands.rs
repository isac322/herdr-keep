//! What the user asks a machine to do.

use std::sync::Arc;

use serde_json::{Map, Value, json};

use crate::CoreError;
use crate::hub::HubView;
use crate::machine::{Machine, on_rt, on_rt_while_wanted};
use crate::model::{Json, Session, Shelf, ThreadAction, truth};
use crate::projects::folder_leaf;

#[derive(uniffi::Enum, Clone, Debug, PartialEq)]
pub enum SessionCommand {
    Pin,
    Unpin,
    Snooze {
        until_ms: i64,
    },
    Wake,
    /// `kill_children`: end or keep the helpers; None when the user was not asked.
    Settle {
        kill_children: Option<bool>,
    },
    Unsettle,
    Archive,
    Restore,
    Delete,
    Rename {
        title: Option<String>,
    },
    DismissWoke,
    AwaitChildren {
        awaiting: bool,
    },
    MarkSeen,
    MarkUnread,
    Unload,
    Resume,
    KillChild {
        address: String,
    },
}

/// The way back after a thread was settled or snoozed.
#[derive(uniffi::Record, Clone, Debug, PartialEq)]
pub struct PutBack {
    /// What the user knows the command as.
    pub action: ThreadAction,
    pub command: SessionCommand,
}

/// Returns `s`, as it was before it was settled or snoozed by `action`, to its shelf. It stops no helper.
#[uniffi::export]
pub fn put_back(s: Session, action: ThreadAction, now_ms: i64) -> PutBack {
    let until = s.snoozed_until.filter(|until| *until > now_ms);
    let (action, command) = match (s.shelf, until) {
        (Shelf::Pinned, _) => (ThreadAction::Pin, SessionCommand::Pin),
        (Shelf::Settled, _) => (
            ThreadAction::Settle,
            SessionCommand::Settle {
                kill_children: Some(false),
            },
        ),
        (Shelf::Snoozed, Some(until_ms)) => {
            (ThreadAction::Snooze, SessionCommand::Snooze { until_ms })
        }
        _ if action == ThreadAction::Settle => (ThreadAction::Unsettle, SessionCommand::Unsettle),
        _ => (ThreadAction::Wake, SessionCommand::Wake),
    };
    PutBack { action, command }
}

impl SessionCommand {
    /// The daemon's method and its parameters. `s` is the thread as the user saw it.
    fn request(self, s: &Session, view: &HubView) -> (&'static str, Value) {
        let shown = view.should_resume(s, false);
        let (method, mut params, resume) = match self {
            Self::Pin => ("session.pin", json!({"pinned": true}), shown),
            Self::Unpin => ("session.pin", json!({"pinned": false}), false),
            Self::Snooze { until_ms } => ("session.snooze", json!({"until_ms": until_ms}), false),
            Self::Wake => ("session.wake", json!({}), shown),
            Self::Settle { kill_children } => {
                let mut params = json!({"settled": true, "reason": "manual"});
                if let Some(kill) = kill_children {
                    params["cascade"] = json!(if kill {
                        "kill_children"
                    } else {
                        "keep_children"
                    });
                }
                ("session.settle", params, false)
            }
            Self::Unsettle => ("session.settle", json!({"settled": false}), shown),
            Self::Archive => ("session.archive", json!({"archived": true}), false),
            Self::Restore => (
                "session.archive",
                json!({"archived": false}),
                view.should_resume(s, true),
            ),
            Self::Delete => ("session.delete", json!({}), false),
            Self::Rename { title } => ("session.rename", json!({"title": title}), false),
            Self::DismissWoke => ("session.dismiss_woke", json!({}), false),
            Self::AwaitChildren { awaiting } => (
                "session.await_children",
                json!({"awaiting": awaiting}),
                false,
            ),
            Self::MarkSeen => {
                let turn = s.seen_turn.max(s.last_turn);
                ("session.mark_seen", json!({"seen_turn": turn}), false)
            }
            Self::MarkUnread => ("session.mark_unread", json!({}), false),
            Self::Unload => ("session.unload", json!({}), false),
            Self::Resume => (
                "session.resume",
                json!({"unsettle": true, "wake": true}),
                false,
            ),
            Self::KillChild { address } => {
                ("session.kill_child", json!({"address": address}), false)
            }
        };
        params["target_core"] = json!(s.core_id);
        params["tab_id"] = json!(s.tab_id);
        if resume {
            params["resume_if_unloaded"] = json!(true);
        }
        (method, params)
    }
}

#[derive(uniffi::Record, Clone, Debug, PartialEq, Eq)]
pub struct FolderEntry {
    pub name: String,
    pub path: String,
    pub is_git: bool,
}

#[derive(uniffi::Record, Clone, Debug, PartialEq, Eq)]
pub struct FolderPage {
    pub cwd: String,
    pub entries: Vec<FolderEntry>,
    pub has_more: bool,
}

#[derive(uniffi::Enum, Clone, Copy, Debug, PartialEq, Eq)]
pub enum ThreadMode {
    Worktree,
    Local,
    /// Without a project.
    Scratch,
}

#[derive(uniffi::Record, Clone, Debug)]
pub struct NewThread {
    pub core_id: String,
    pub mode: ThreadMode,
    /// Ignored for `Scratch`.
    pub folder: String,
    pub project_name: Option<String>,
    pub agent: String,
    /// Used by `Worktree` alone. Blank lets the daemon name it.
    pub branch: String,
}

/// The step of starting a thread that gave no usable answer.
#[derive(uniffi::Enum, Clone, Copy, Debug, PartialEq, Eq)]
pub enum ThreadStep {
    /// This connection does not reach the machine.
    Reach,
    Prepare,
    Folder,
    Terminal,
}

fn random_id(prefix: &str) -> String {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).expect("the system's random source");
    bytes
        .iter()
        .fold(prefix.to_owned(), |id, b| id + &format!("{b:02x}"))
}

struct NewTab<'a> {
    id: &'a str,
    terminal: &'a str,
    folder: &'a str,
    space_name: &'a str,
    /// Join the space that already shows this folder.
    reuse_space: bool,
}

/// Add a tab to a herdr-app document and make it the active one. Returns its space's id.
fn add_tab(doc: &mut Value, tab: &NewTab) -> String {
    if !doc.is_object() {
        *doc = Value::Object(Map::new());
    }
    if !doc.at("spaces").is_array() {
        doc["spaces"] = json!([]);
    }
    let view = json!({
        "id": tab.id, "name": "", "active": true,
        "root": {"id": random_id("p"), "type": "row", "children": [{
            "id": random_id("p"), "type": "block", "size": {"weight": 1.0},
            "content": {"terminal": tab.terminal},
        }]},
    });
    let spaces = doc["spaces"].as_array_mut().expect("just ensured");
    for space in spaces.iter_mut().filter(|s| s.is_object()) {
        space["active"] = json!(false);
        if !space.at("tabs").is_array() {
            space["tabs"] = json!([]);
        }
        let tabs = space["tabs"].as_array_mut().expect("just ensured");
        for t in tabs.iter_mut().filter(|t| t.is_object()) {
            t["active"] = json!(false);
        }
    }
    let known = spaces.iter_mut().find(|s| {
        tab.reuse_space
            && s.at("folder").as_str() == Some(tab.folder)
            && !s.at("machine").is_string()
            && s.at("id").is_string()
    });
    if let Some(space) = known {
        space["active"] = json!(true);
        let tabs = space["tabs"].as_array_mut().expect("just ensured");
        tabs.push(view);
        return space.text("id").expect("just checked");
    }
    let id = random_id("sp");
    spaces.push(json!({
        "id": id, "name": tab.space_name, "folder": tab.folder, "machine": null,
        "active": true, "tabs": [view],
    }));
    id
}

fn on(alias: Option<&str>, mut params: Value) -> Value {
    if let Some(alias) = alias {
        params["on"] = json!(alias);
    }
    params
}

/// The agents a new thread can run, `shell` last.
fn agent_choices(probe: Option<&Value>) -> Vec<String> {
    let known: Vec<(String, bool)> = match probe {
        Some(Value::Object(map)) if !map.get("agents").is_some_and(Value::is_array) => map
            .iter()
            .map(|(id, v)| {
                let found = truth(v).or(v.flag("available")).or(v.flag("installed"));
                (id.clone(), found.unwrap_or(true))
            })
            .collect(),
        Some(v) => v
            .as_array()
            .map_or(v.list("agents"), Vec::as_slice)
            .iter()
            .filter_map(|a| {
                let id = a
                    .text("id")
                    .or(a.text("agent"))
                    .or(a.as_str().map(str::to_owned))?;
                let found = a.flag("available").or(a.flag("installed"));
                Some((id, found.unwrap_or(true)))
            })
            .collect(),
        None => Vec::new(),
    };
    // Older or temporarily unavailable daemons may not answer. Keep manual choices then.
    if known.is_empty() {
        return ["shell", "claude", "codex"].map(String::from).into();
    }
    let mut ids: Vec<String> = Vec::new();
    let found = known
        .into_iter()
        .filter(|(_, found)| *found)
        .map(|(id, _)| id);
    for id in found.chain(["shell".into()]) {
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    ids
}

/// The agents to offer while no machine answers what it has.
#[uniffi::export]
pub fn default_agents() -> Vec<String> {
    agent_choices(None)
}

impl Machine {
    /// One herdr-core step over the machine's current connection.
    async fn step(self: &Arc<Self>, method: &str, params: Value) -> Result<Value, CoreError> {
        let (machine, _open) = self.latest().await?;
        machine.hc(method, params).await
    }

    /// Each step uses the machine's current connection: the phone may change networks on the way.
    async fn create_thread(self: &Arc<Self>, new: NewThread) -> Result<String, CoreError> {
        let step = |step| CoreError::NewThread { step };
        let snap = self.state.snapshot();
        let alias = snap.alias(&new.core_id).ok_or(step(ThreadStep::Reach))?;
        let scratch = new.mode == ThreadMode::Scratch;
        let mut params = json!({
            "target_core": new.core_id, "folder": if scratch { "" } else { &new.folder },
            "is_scratch": scratch, "agent": new.agent, "name": "",
        });
        match new.mode {
            ThreadMode::Worktree => params["worktree_mode"] = json!("worktree"),
            ThreadMode::Local => params["worktree_mode"] = json!("local"),
            ThreadMode::Scratch => {}
        }
        if new.mode == ThreadMode::Worktree && !new.branch.trim().is_empty() {
            params["branch_name"] = json!(new.branch.trim());
        }
        let prep = {
            let (machine, _open) = self.latest().await?;
            machine.keep("workspace.prepare_thread", params).await?
        };
        if prep.flag("ok") != Some(true) {
            return Err(prep
                .text("error")
                .map_or(step(ThreadStep::Prepare), CoreError::other));
        }
        let folder = prep.text("folder").ok_or(step(ThreadStep::Folder))?;
        let mut run = json!({"cwd": folder, "keep": true, "rm": false});
        if !prep.list("argv").is_empty() {
            run["argv"] = prep.at("argv").clone();
        }
        let run = self.step("terminal.run", on(alias, run)).await?;
        let address = run
            .text("address")
            .or_else(|| run.at("terminal").text("address"))
            .ok_or(step(ThreadStep::Terminal))?;
        let local = alias
            .and_then(|a| address.strip_prefix(a)?.strip_prefix('/'))
            .unwrap_or(&address);
        let space_name = if scratch {
            "No project" // Herdr's saved name for it, not UI text.
        } else {
            new.project_name
                .as_deref()
                .unwrap_or_else(|| folder_leaf(&folder))
        };
        let tab_id = random_id("tb");
        let tab = NewTab {
            id: &tab_id,
            terminal: local,
            folder: &folder,
            space_name,
            reuse_space: new.mode == ThreadMode::Local,
        };
        // The desktop app may save the document at the same time.
        let mut attempt = 0;
        let space_id = loop {
            let got = self
                .step("doc.get", on(alias, json!({"name": "herdr-app"})))
                .await?;
            let mut doc = got.at("value").clone();
            let space_id = add_tab(&mut doc, &tab);
            let version = got.int("version").unwrap_or(0);
            let save = json!({"name": "herdr-app", "value": doc, "version": version});
            match self.step("doc.set", on(alias, save)).await {
                Ok(_) => break space_id,
                Err(e) if attempt == 5 => return Err(e),
                Err(_) => attempt += 1,
            }
        };
        let labels = json!({
            "herdr.space": space_id, "herdr.tab": tab_id, "herdr.seen": "1",
            "where": format!("space:{space_id}"),
        });
        let label = json!({"terminal": local, "labels": labels});
        self.step("terminal.label", on(alias, label)).await?;
        if let Ok((machine, _open)) = self.latest().await {
            machine.read_doc(&new.core_id, alias).await;
        }
        Ok(tab_id)
    }
}

#[uniffi::export]
impl Machine {
    /// `session` as the user saw it when they asked: a newer turn stays unread.
    pub async fn run_session(
        self: Arc<Self>,
        view: Arc<HubView>,
        session: Session,
        command: SessionCommand,
    ) -> Result<(), CoreError> {
        let (method, params) = command.request(&session, &view);
        on_rt(async move { self.keep(method, params).await.map(drop) }).await
    }

    /// The last lines an unloaded thread showed.
    pub async fn preview(
        self: Arc<Self>,
        core_id: String,
        tab_id: String,
    ) -> Result<Vec<String>, CoreError> {
        let params = json!({"target_core": core_id, "tab_id": tab_id});
        let v = on_rt(async move { self.keep("session.preview", params).await }).await?;
        let lines = v.list("lines").iter();
        Ok(lines
            .filter_map(|l| l.as_str().map(str::to_owned))
            .collect())
    }

    pub async fn list_folders(
        self: Arc<Self>,
        core_id: String,
        path: String,
        query: String,
        offset: i32,
    ) -> Result<FolderPage, CoreError> {
        let params = json!({
            "target_core": core_id, "path": path, "query": query, "offset": offset, "limit": 60,
        });
        let v = on_rt(async move { self.keep("fs.dirs", params).await }).await?;
        if let Some(error) = v.text("error") {
            return Err(CoreError::other(error));
        }
        let entry = |e: &Value| {
            let path = e.text("path")?;
            Some(FolderEntry {
                name: e
                    .text("name")
                    .unwrap_or_else(|| folder_leaf(&path).to_owned()),
                is_git: e.flag("isGit") == Some(true),
                path,
            })
        };
        Ok(FolderPage {
            cwd: v.text("cwd").unwrap_or(path),
            entries: v.list("dirs").iter().filter_map(entry).collect(),
            has_more: v.flag("hasMore") == Some(true),
        })
    }

    /// False when the daemon does not accept the folder as a project.
    pub async fn add_project(
        self: Arc<Self>,
        core_id: String,
        folder: String,
    ) -> Result<bool, CoreError> {
        let params = json!({"target_core": core_id, "folder": folder, "allow_home_git": true});
        let v = on_rt(async move { self.keep("project.upsert", params).await }).await?;
        Ok(v.flag("skipped") != Some(true))
    }

    pub async fn rename_project(
        self: Arc<Self>,
        core_id: String,
        key: String,
        name: String,
    ) -> Result<(), CoreError> {
        let params = json!({"target_core": core_id, "key": key, "name": name});
        on_rt(async move { self.keep("project.rename", params).await.map(drop) }).await
    }

    /// A project's icon; None when it has none or it is larger than 512 KiB.
    pub async fn read_favicon(
        self: Arc<Self>,
        core_id: String,
        path: String,
    ) -> Result<Option<Vec<u8>>, CoreError> {
        let params = json!({"target_core": core_id, "rel_path": path});
        let v = on_rt(async move { self.keep("project.read_favicon", params).await }).await?;
        let hex = v
            .at("hex")
            .as_str()
            .filter(|h| (2..=1_048_576).contains(&h.len()));
        Ok(hex.and_then(decode_hex))
    }

    /// The agents a new thread on this core can run.
    pub async fn probe_agents(self: Arc<Self>, core_id: String) -> Vec<String> {
        let params = json!({"target_core": core_id});
        let probe = on_rt(async move { self.keep("env.probe_agents", params).await }).await;
        agent_choices(probe.ok().as_ref())
    }

    /// Start a thread the way herdr-app does: herdr-keepd prepares the folder and the command,
    /// then this client runs the terminal and adds its tab to the `herdr-app` document, where
    /// the daemon picks it up. Returns the new tab's id.
    pub async fn new_thread(self: Arc<Self>, new: NewThread) -> Result<String, CoreError> {
        on_rt_while_wanted(async move { self.create_thread(new).await }).await
    }

    /// Delete a thread by its id, also before the daemon has reported it.
    pub async fn delete_thread(
        self: Arc<Self>,
        core_id: String,
        tab_id: String,
    ) -> Result<(), CoreError> {
        let params = json!({"target_core": core_id, "tab_id": tab_id});
        on_rt(async move { self.keep("session.delete", params).await.map(drop) }).await
    }

    /// Save a file next to a terminal's machine and return its path there.
    pub async fn put_file(
        self: Arc<Self>,
        terminal: String,
        name: String,
        data: Vec<u8>,
    ) -> Result<Option<String>, CoreError> {
        let data = data_encoding::BASE64.encode(&data);
        let params = json!({"terminal": terminal, "name": name, "data": data});
        let v = on_rt(async move { self.hc("terminal.put", params).await }).await?;
        Ok(v.text("path"))
    }
}

fn decode_hex(hex: &str) -> Option<Vec<u8>> {
    data_encoding::HEXLOWER_PERMISSIVE
        .decode(hex.as_bytes())
        .ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::tests::thread;

    fn params(s: &Session, command: SessionCommand) -> Value {
        command.request(s, &HubView::default()).1
    }

    // Guards: W6
    #[test]
    fn a_handled_thread_goes_back_to_the_shelf_it_came_from() {
        let back = |extra: Value, action| {
            let mut v = json!({"id": "t"});
            v.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            let s = thread(v).session;
            let back = put_back(s.clone(), action, 100);
            let (method, params) = back.command.request(&s, &HubView::default());
            (back.action, method, params)
        };
        let (settle, snooze) = (ThreadAction::Settle, ThreadAction::Snooze);
        let asleep = json!({"shelf": "snoozed", "snoozedUntil": 101});
        let (action, method, params) = back(asleep, settle);
        assert_eq!((action, method), (snooze, "session.snooze"));
        assert_eq!(params.int("until_ms"), Some(101));
        let (action, method, params) = back(json!({"shelf": "settled"}), snooze);
        assert_eq!((action, method), (settle, "session.settle"));
        assert_eq!(params.flag("settled"), Some(true));
        assert_eq!(params.text("cascade").as_deref(), Some("keep_children"));
        assert_eq!(
            back(json!({"shelf": "pinned"}), settle).0,
            ThreadAction::Pin
        );
        assert_eq!(back(json!({}), settle).0, ThreadAction::Unsettle);
        assert_eq!(back(json!({}), snooze).0, ThreadAction::Wake);
        let overslept = json!({"shelf": "snoozed", "snoozedUntil": 100});
        assert_eq!(back(overslept, settle).0, ThreadAction::Unsettle);
    }

    #[test]
    fn commands_name_the_thread_and_resume_only_what_was_unloaded() {
        let mut t = thread(json!({"id": "t", "seenTurn": 3, "lastTurn": 5})).session;
        // The daemon has reported turn 6 since the user looked.
        let newer = HubView {
            threads: vec![thread(json!({"id": "t", "seenTurn": 3, "lastTurn": 6}))],
            ..Default::default()
        };
        assert_eq!(
            SessionCommand::MarkSeen.request(&t, &newer),
            (
                "session.mark_seen",
                json!({"seen_turn": 5, "target_core": "core", "tab_id": "t"})
            ),
        );
        assert!(
            params(&t, SessionCommand::Pin)
                .at("resume_if_unloaded")
                .is_null()
        );
        t.unloaded = true;
        let off = HubView {
            no_resume: [t.core_id.clone()].into(),
            ..Default::default()
        };
        let quiet = SessionCommand::Pin.request(&t, &off).1;
        assert_eq!(quiet.flag("resume_if_unloaded"), None);
        for c in [
            SessionCommand::Pin,
            SessionCommand::Wake,
            SessionCommand::Unsettle,
            SessionCommand::Restore,
        ] {
            assert_eq!(
                params(&t, c.clone()).flag("resume_if_unloaded"),
                Some(true),
                "{c:?}"
            );
        }
        for c in [SessionCommand::Unpin, SessionCommand::Archive] {
            assert_eq!(
                params(&t, c.clone()).flag("resume_if_unloaded"),
                None,
                "{c:?}"
            );
        }
        let settle = |kill| {
            params(
                &t,
                SessionCommand::Settle {
                    kill_children: kill,
                },
            )
            .text("cascade")
        };
        assert_eq!(settle(None), None);
        assert_eq!(settle(Some(true)).as_deref(), Some("kill_children"));
        assert_eq!(settle(Some(false)).as_deref(), Some("keep_children"));
    }

    fn tab(reuse_space: bool) -> NewTab<'static> {
        NewTab {
            id: "new",
            terminal: "t9",
            folder: "/work",
            space_name: "work",
            reuse_space,
        }
    }

    #[test]
    fn a_new_tab_is_the_only_active_one_and_the_rest_of_the_document_stays() {
        let before = json!({"theme": "x", "spaces": [
            {"id": "far", "folder": "/work", "machine": "box", "active": false, "tabs": []},
            {"id": "s", "folder": "/work", "active": true, "extra": 1, "tabs": [{"id": "old", "active": true}]},
        ]});
        let mut doc = before.clone();
        assert_eq!(add_tab(&mut doc, &tab(true)), "s");
        assert_eq!(
            (doc.text("theme").as_deref(), doc["spaces"][1].int("extra")),
            (Some("x"), Some(1))
        );
        let tabs = doc["spaces"][1].list("tabs");
        let active: Vec<_> = tabs
            .iter()
            .map(|t| (t.text("id").unwrap(), t.flag("active").unwrap()))
            .collect();
        assert_eq!(active, [("old".into(), false), ("new".into(), true)]);
        assert_eq!(crate::model::parse_layouts(&doc)[1].terminals, ["t9"]);

        let mut doc = before;
        let id = add_tab(&mut doc, &tab(false));
        let spaces = doc.list("spaces");
        assert_eq!((spaces.len(), spaces[2].text("id")), (3, Some(id)));
        let active: Vec<_> = spaces.iter().map(|s| s.flag("active")).collect();
        assert_eq!(active, [Some(false), Some(false), Some(true)]);
    }

    #[test]
    fn a_space_without_tabs_gets_a_list() {
        let mut doc =
            json!({"spaces": [{"id": "s", "folder": "/work", "machine": false}, {"id": "o"}]});
        assert_eq!(add_tab(&mut doc, &tab(true)), "s");
        assert_eq!(doc["spaces"][0].list("tabs").len(), 1);
        assert_eq!(doc["spaces"][1]["tabs"], json!([]));
    }

    #[test]
    fn the_first_tab_creates_the_document() {
        let mut doc = Value::Null;
        add_tab(&mut doc, &tab(true));
        assert_eq!(crate::model::parse_layouts(&doc).len(), 1);
    }

    #[test]
    fn agent_choices_accept_every_answer_a_daemon_gives() {
        let choices = |v: Value| agent_choices(Some(&v));
        let found = ["claude", "shell"];
        assert_eq!(
            choices(json!({"agents": [{"id": "claude"}, {"id": "codex", "available": false}]})),
            found
        );
        assert_eq!(
            choices(json!([{"agent": "claude", "installed": true}, "shell"])),
            found
        );
        assert_eq!(
            choices(json!({"claude": true, "codex": {"installed": false}})),
            found
        );
        assert_eq!(agent_choices(None), ["shell", "claude", "codex"]);
        assert_eq!(choices(json!({"agents": []})), ["shell", "claude", "codex"]);
    }

    #[test]
    fn hex_needs_whole_bytes() {
        assert_eq!(decode_hex("00fF"), Some(vec![0, 255]));
        assert_eq!(decode_hex("0"), None);
        assert_eq!(decode_hex("zz"), None);
    }
}
