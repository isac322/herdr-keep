//! What the UI shows, and how it is read from daemon and herdr-core JSON.

use std::hash::{DefaultHasher, Hash, Hasher};

use serde_json::{Map, Value};

pub(crate) trait Json {
    fn at(&self, key: &str) -> &Value;
    fn text(&self, key: &str) -> Option<String>;
    /// Like `text`, but a blank string counts as missing.
    fn filled(&self, key: &str) -> Option<String>;
    fn int(&self, key: &str) -> Option<i64>;
    fn flag(&self, key: &str) -> Option<bool>;
    fn list(&self, key: &str) -> &[Value];
}

/// A Boolean, also when it is written as a string.
pub(crate) fn truth(v: &Value) -> Option<bool> {
    let is = |word: &str| v.as_str().is_some_and(|s| s.eq_ignore_ascii_case(word));
    v.as_bool()
        .or_else(|| is("true").then_some(true))
        .or_else(|| is("false").then_some(false))
}

/// Equal for texts that differ only in case, character by character: `İ` equals `i`.
pub(crate) fn fold_case(s: &str) -> String {
    s.chars()
        .map(|c| {
            let mut upper = c.to_uppercase();
            let c = if upper.len() == 1 { upper.next() } else { None }.unwrap_or(c);
            c.to_lowercase().next().unwrap_or(c)
        })
        .collect()
}

/// A sort key that orders texts as Kotlin, Swift's `NSString` and JavaScript do.
pub(crate) fn utf16(s: &str) -> Vec<u16> {
    s.encode_utf16().collect()
}

impl Json for Value {
    fn at(&self, key: &str) -> &Value {
        self.get(key).unwrap_or(&Value::Null)
    }
    fn text(&self, key: &str) -> Option<String> {
        self.at(key).as_str().map(str::to_owned)
    }
    fn filled(&self, key: &str) -> Option<String> {
        self.text(key).filter(|s| !s.trim().is_empty())
    }
    fn int(&self, key: &str) -> Option<i64> {
        let v = self.at(key);
        let written = || v.as_str().and_then(|s| s.parse().ok());
        v.as_i64()
            .or_else(|| v.as_str()?.parse().ok())
            .or_else(|| v.as_f64().or_else(written).map(|f: f64| f as i64))
    }
    fn flag(&self, key: &str) -> Option<bool> {
        truth(self.at(key))
    }
    fn list(&self, key: &str) -> &[Value] {
        self.at(key).as_array().map_or(&[], Vec::as_slice)
    }
}

pub(crate) fn entries(v: &Value) -> impl Iterator<Item = (&String, &Value)> {
    v.as_object().into_iter().flat_map(Map::iter)
}

/// What a thread asks of you (protocol/session_semantics.json).
#[derive(uniffi::Enum, Clone, Copy, Debug, PartialEq, Eq)]
pub enum Attention {
    Approval,
    Input,
    Failed,
    Woke,
    PlanReady,
    None,
}

impl Attention {
    pub(crate) fn of(kind: Option<&str>) -> Self {
        match kind {
            Some("pending_approval") => Self::Approval,
            Some("awaiting_input") => Self::Input,
            Some("failed") => Self::Failed,
            Some("woke") => Self::Woke,
            Some("plan_ready") => Self::PlanReady,
            _ => Self::None,
        }
    }
}

#[derive(uniffi::Enum, Clone, Copy, Debug, PartialEq, Eq)]
pub enum Shelf {
    Active,
    Pinned,
    Snoozed,
    Settled,
    Archived,
}

impl Shelf {
    fn of(name: Option<&str>) -> Self {
        match name {
            Some("pinned") => Self::Pinned,
            Some("snoozed") => Self::Snoozed,
            Some("settled") => Self::Settled,
            Some("archived") => Self::Archived,
            _ => Self::Active,
        }
    }
    pub(crate) fn is_open(self) -> bool {
        matches!(self, Self::Active | Self::Pinned)
    }
}

/// The one state a thread's row shows.
#[derive(uniffi::Enum, Clone, Copy, Debug, PartialEq, Eq)]
pub enum ThreadMark {
    Approval,
    Input,
    Plan,
    Failed,
    Woke,
    Working,
    Dormant,
    Done,
    Idle,
}

impl ThreadMark {
    pub(crate) fn needs_you(self) -> bool {
        matches!(
            self,
            Self::Approval | Self::Input | Self::Plan | Self::Failed | Self::Woke
        )
    }
}

/// Whether a thread with this mark waits for the user.
#[uniffi::export]
pub fn mark_needs_you(mark: ThreadMark) -> bool {
    mark.needs_you()
}

/// Something the user can do with a thread.
#[derive(uniffi::Enum, Clone, Copy, Debug, PartialEq, Eq)]
pub enum ThreadAction {
    Pin,
    Unpin,
    Snooze,
    Wake,
    Settle,
    Unsettle,
    Archive,
    Restore,
    Delete,
    Rename,
    DismissWoke,
    AwaitChildren,
    StopAwaiting,
    MarkRead,
    MarkUnread,
    Unload,
}

#[derive(uniffi::Record, Clone, Debug, PartialEq)]
pub struct ChildAgent {
    /// As its own machine knows it; commands take this one.
    pub address: String,
    /// As the connection that carries the thread's terminals knows it.
    pub terminal: String,
    pub name: Option<String>,
    pub agent: Option<String>,
    pub status: Option<String>,
}

#[derive(uniffi::Record, Clone, Debug, PartialEq)]
pub struct PullRequest {
    pub number: Option<i64>,
}

impl PullRequest {
    pub(crate) fn parse(v: &Value) -> Self {
        PullRequest {
            number: v.int("number").filter(|n| *n > 0),
        }
    }
}

/// One terminal of a thread: its own panes first, then helpers in other terminals.
#[derive(uniffi::Record, Clone, Debug, PartialEq)]
pub struct ThreadTab {
    /// As the connection that carries the thread's terminals knows it.
    pub address: String,
    /// None for a pane without a name; the app then names it by `pane`.
    pub name: Option<String>,
    /// Position among the thread's own panes; 0 is the main one. None for a helper.
    pub pane: Option<u32>,
    pub status: Option<String>,
    pub child: Option<ChildAgent>,
}

/// One Keep thread (a herdr-app tab).
#[derive(uniffi::Record, Clone, Debug, PartialEq)]
pub struct Session {
    /// Stable key across machines: `<core_id>/<tab_id>`.
    pub key: String,
    pub tab_id: String,
    /// Changes with whatever the daemon says about this thread, and with nothing else.
    pub report: u64,
    pub core_id: String,
    /// The connection that carries this thread's terminals.
    pub conn_id: String,
    /// The machine's alias on that connection; None when it is connected directly.
    pub peer_alias: Option<String>,
    pub machine_name: String,
    /// The daemon's title. Lists show `SidebarRow.title` instead.
    pub title: String,
    /// The title the user gave or the daemon stored, for editing.
    pub stored_title: Option<String>,
    pub agent: Option<String>,
    pub branch: Option<String>,
    pub shelf: Shelf,
    pub unloaded: bool,
    pub working: bool,
    /// The last turn finished, whether or not it was read.
    pub completed: bool,
    pub attention: Attention,
    pub needs_you: bool,
    pub mark: ThreadMark,
    pub unread: bool,
    pub last_turn: i64,
    pub seen_turn: i64,
    pub last_activity_at: i64,
    /// What the row's age counts from: when the thread began to need you, otherwise its last activity.
    pub age_since: i64,
    pub working_since: Option<i64>,
    pub snoozed_until: Option<i64>,
    pub settled_at: Option<i64>,
    pub archived_at: Option<i64>,
    pub children: Vec<ChildAgent>,
    /// The address of the helper whose request the thread shows as its own, while that helper is listed.
    pub asking_helper: Option<String>,
    /// Helpers that settling this thread would affect.
    pub active_child_count: i32,
    pub settle_needs_confirm: bool,
    pub can_archive: bool,
    /// `guards.archiveBlockedReason`: self_busy, child_attention, child_working or children_active.
    pub archive_blocked_reason: Option<String>,
    pub is_scratch: bool,
    /// The pull requests this thread pushed, or else the one of its branch.
    pub pull_requests: Vec<PullRequest>,
    pub handoff_target: Option<String>,
    pub handing_off: bool,
    pub tabs: Vec<ThreadTab>,
    /// The actions of the thread's menu that change where it is listed or what it says. The first three move it
    /// between shelves: pin, snooze, settle, or the way back from each.
    pub actions: Vec<ThreadAction>,
    /// Wait for the helpers, or stop waiting for them.
    pub await_action: Option<ThreadAction>,
}

/// Where a thread was moved to.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum MovedTo {
    Core(String),
    /// The id of the thread there. Older daemons stored a machine name that only they may use.
    Tab(String),
}

/// A thread with the facts that only the core's own rules use.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Thread {
    pub session: Session,
    pub moved_to: Option<MovedTo>,
    pub created_at: i64,
    pub updated_at: i64,
    pub pinned_at: Option<i64>,
    /// Zero unless the daemon says that this thread goes before others.
    pub urgency: i32,
    /// The rank of any attention, also in places it does not lift.
    pub attention_rank: i32,
    pub cwd: Option<String>,
    pub space_id: Option<String>,
    pub space_name: Option<String>,
    pub space_folder: Option<String>,
    /// The title found by the rules in titles.rs; None when only a generic one is left.
    pub display_title: Option<String>,
    pub manual_title: bool,
    /// The connection that carries its terminals has its layout.
    pub has_layout: bool,
}

/// What titles.rs chooses from.
#[derive(Default)]
pub(crate) struct TitleSources {
    pub manual: bool,
    pub transcript: Option<String>,
    pub terminal: Option<String>,
    pub snapshot: Option<String>,
    pub tab: Option<String>,
}

pub(crate) struct Route<'a> {
    pub core_id: &'a str,
    pub peer_alias: Option<&'a str>,
    pub conn_id: &'a str,
    pub machine_name: &'a str,
}

pub(crate) fn parse_thread(v: &Value, route: &Route) -> Option<(Thread, TitleSources)> {
    let tab_id = v.text("id")?;
    let snap = v.at("snapshot");
    let attention_view = v.at("primaryAttention");
    let rollup = v.at("children");
    let guards = v.at("guards");
    let own = v.text("ownActivity").unwrap_or_else(|| "idle".into());
    let activity = v.text("effectiveActivity").unwrap_or_else(|| own.clone());
    let children: Vec<ChildAgent> = rollup
        .list("items")
        .iter()
        .filter_map(|c| {
            let address = c.text("address")?;
            Some(ChildAgent {
                terminal: address.clone(),
                address,
                name: c.text("name"),
                agent: c.text("agent"),
                status: c.text("status").or_else(|| c.text("termState")),
            })
        })
        .collect();
    let unloaded = v.text("residency").as_deref() == Some("unloaded");
    let (live, last, snapshot) = (
        v.text("liveAgent"),
        v.text("lastKnownAgent"),
        snap.text("agent"),
    );
    let agent = if unloaded {
        snapshot.or(last).or(live)
    } else {
        live.clone()
            .filter(|a| a != "shell")
            .or(last)
            .or(snapshot)
            .or(live)
    };
    let shelf = Shelf::of(v.at("shelf").as_str());
    let working = v.flag("isWorkingEffective") == Some(true);
    let unread = v.flag("unread") == Some(true);
    let attention = Attention::of(attention_view.at("kind").as_str());
    let elevates =
        attention != Attention::None && attention_view.flag("elevatesInActive") == Some(true);
    let attention_rank = attention_view
        .int("urgencyRank")
        .filter(|_| attention_view.at("kind").is_string())
        .unwrap_or(0) as i32;
    let awaiting = v.int("awaitingChildrenSince");
    let count = |key: &str| rollup.int(key).unwrap_or(0) as i32;
    let (children_working, children_attention) = (count("working"), count("attention"));
    let active_children = guards.int("activeChildCount").unwrap_or(0) as i32;

    let await_action = if shelf != Shelf::Active {
        None
    } else if awaiting.is_some() && working {
        Some(ThreadAction::StopAwaiting)
    } else if !unloaded
        && !working
        && !matches!(
            own.as_str(),
            "working" | "pending_approval" | "awaiting_input" | "failed" | "plan_ready"
        )
        && v.int("workingLeftAt").is_none()
        && children_working > 0
        && children_attention == 0
        && count("failed") == 0
        && v.list("recentFailedChildren").is_empty()
    {
        Some(ThreadAction::AwaitChildren)
    } else {
        None
    };
    let mut actions = vec![
        if shelf == Shelf::Pinned {
            ThreadAction::Unpin
        } else {
            ThreadAction::Pin
        },
        if shelf == Shelf::Snoozed {
            ThreadAction::Wake
        } else {
            ThreadAction::Snooze
        },
        if shelf == Shelf::Settled {
            ThreadAction::Unsettle
        } else {
            ThreadAction::Settle
        },
    ];
    if v.at("wake").int("seq").is_some() {
        actions.push(ThreadAction::DismissWoke);
    }
    actions.push(if unread {
        ThreadAction::MarkRead
    } else {
        ThreadAction::MarkUnread
    });
    actions.push(ThreadAction::Rename);

    let mark = if unloaded || !shelf.is_open() {
        ThreadMark::Dormant
    } else {
        match if elevates { attention } else { Attention::None } {
            Attention::Approval => ThreadMark::Approval,
            Attention::Input => ThreadMark::Input,
            Attention::PlanReady => ThreadMark::Plan,
            Attention::Failed => ThreadMark::Failed,
            Attention::Woke => ThreadMark::Woke,
            Attention::None if working => ThreadMark::Working,
            Attention::None if unread => ThreadMark::Done,
            Attention::None => ThreadMark::Idle,
        }
    };
    let last_activity_at = v.int("lastActivityAt").unwrap_or(0);
    let age_since = mark
        .needs_you()
        .then(|| attention_view.int("sinceMs"))
        .flatten()
        .unwrap_or(last_activity_at);
    let asking_helper = if attention_view.at("source").as_str() == Some("child") {
        let mut asks = children
            .iter()
            .filter(|c| match attention_view.text("childAddress") {
                Some(address) => c.address == address,
                // An older daemon doesn't name the helper; then only a single match is certain.
                None => c.status.as_deref() == attention_view.at("kind").as_str(),
            });
        asks.next()
            .filter(|_| asks.next().is_none())
            .map(|c| c.address.clone())
    } else {
        None
    };
    let snapshot_title = snap.text("title");
    let mut report = DefaultHasher::new();
    v.hash(&mut report);
    let session = Session {
        report: report.finish(),
        key: format!("{}/{tab_id}", route.core_id),
        tab_id,
        core_id: route.core_id.into(),
        conn_id: route.conn_id.into(),
        peer_alias: route.peer_alias.map(str::to_owned),
        machine_name: route.machine_name.into(),
        title: v
            .filled("title")
            .or_else(|| snapshot_title.clone())
            .unwrap_or_else(|| "Untitled".into()),
        stored_title: v.text("title"),
        agent,
        branch: snap.text("branch"),
        shelf,
        unloaded,
        working,
        completed: activity == "completed",
        attention,
        needs_you: attention != Attention::None
            && !matches!(shelf, Shelf::Settled | Shelf::Archived),
        mark,
        unread,
        last_turn: v.int("lastTurn").unwrap_or(0),
        seen_turn: v.int("seenTurn").unwrap_or(0),
        last_activity_at,
        age_since,
        working_since: v.int("workingSince").or(awaiting),
        snoozed_until: v.int("snoozedUntil").or_else(|| v.int("snoozeUntil")),
        settled_at: v.int("settledAt"),
        archived_at: v.int("archivedAt"),
        children,
        asking_helper,
        active_child_count: if active_children > 0 {
            active_children
        } else {
            children_working + children_attention
        },
        settle_needs_confirm: guards.flag("settleNeedsCascadeConfirm") == Some(true)
            || active_children > 0,
        can_archive: guards.flag("canArchive") != Some(false),
        archive_blocked_reason: guards.text("archiveBlockedReason"),
        is_scratch: v.flag("isScratch") == Some(true) || snap.flag("isScratch") == Some(true),
        pull_requests: v
            .list("trackedPrs")
            .iter()
            .filter(|p| p.is_object())
            .map(PullRequest::parse)
            .collect(),
        handoff_target: None,
        handing_off: false,
        tabs: Vec::new(),
        actions,
        await_action,
    };
    let manual = v.at("titleSource").as_str() == Some("manual");
    let lineage = v.at("handoffLineage");
    let thread = Thread {
        moved_to: (lineage.text("toCoreId").map(MovedTo::Core))
            .or_else(|| lineage.text("toTabId").map(MovedTo::Tab)),
        created_at: v.int("createdAt").unwrap_or(0),
        updated_at: v.int("updatedAt").unwrap_or(0),
        pinned_at: v.int("pinnedAt"),
        urgency: if attention_view.flag("elevatesInActive") == Some(true) {
            attention_rank
        } else {
            0
        },
        attention_rank,
        cwd: snap.text("cwd"),
        space_id: v.filled("spaceId"),
        space_name: None,
        space_folder: None,
        display_title: None,
        manual_title: manual,
        has_layout: false,
        session,
    };
    let titles = TitleSources {
        manual,
        transcript: v.text("jsonlTitle"),
        snapshot: snapshot_title,
        ..Default::default()
    };
    Some((thread, titles))
}

/// Git facts about one folder of one machine.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct GitInfo {
    pub cwd: String,
    pub canonical_cwd: Option<String>,
    pub root: Option<String>,
    pub common_dir: Option<String>,
    pub branch: Option<String>,
    pub is_git: bool,
    pub is_worktree: bool,
    pub repo_identity: Option<String>,
    pub remote_slug: Option<String>,
}

impl GitInfo {
    pub(crate) fn parse(v: &Value, cwd: &str) -> Self {
        GitInfo {
            cwd: v.filled("cwd").unwrap_or_else(|| cwd.to_owned()),
            canonical_cwd: v.filled("canonicalCwd"),
            root: v.filled("root"),
            common_dir: v.filled("commonDir"),
            branch: v.filled("branch"),
            is_git: v.flag("isGit") == Some(true),
            is_worktree: v.flag("isWorktree") == Some(true),
            repo_identity: v.filled("repoIdentity"),
            remote_slug: v.filled("remoteSlug"),
        }
    }
}

/// The terminals of one herdr-app tab, and the space it is in.
#[derive(Clone, Debug, Default, PartialEq)]
pub(crate) struct TabLayout {
    pub space_id: String,
    pub space_name: String,
    pub space_folder: Option<String>,
    pub tab_id: String,
    pub tab_name: String,
    pub terminals: Vec<String>,
}

/// The tabs of a herdr-app document, in its order.
pub(crate) fn parse_layouts(doc: &Value) -> Vec<TabLayout> {
    fn walk(node: &Value, out: &mut Vec<String>) {
        out.extend(node.at("content").text("terminal"));
        for child in node.list("children") {
            walk(child, out);
        }
    }
    let mut out: Vec<TabLayout> = Vec::new();
    for space in doc.list("spaces") {
        let Some(space_id) = space.text("id") else {
            continue;
        };
        for tab in space.list("tabs") {
            let Some(tab_id) = tab.text("id") else {
                continue;
            };
            let mut terminals = Vec::new();
            walk(tab.at("root"), &mut terminals);
            let layout = TabLayout {
                space_id: space_id.clone(),
                space_name: space.text("name").unwrap_or_default(),
                space_folder: space.text("folder"),
                tab_name: tab.text("name").unwrap_or_default(),
                tab_id,
                terminals,
            };
            match out.iter_mut().find(|l| l.tab_id == layout.tab_id) {
                Some(known) => *known = layout,
                None => out.push(layout),
            }
        }
    }
    out
}

/// A herdr-core terminal record.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct TermRecord {
    pub address: String,
    pub title: Option<String>,
    pub status: Option<String>,
    pub finished: bool,
    pub cols: u16,
    pub rows: u16,
    pub foreground: Option<String>,
    pub cwd: Option<String>,
    pub agent_title: Option<String>,
}

pub(crate) fn grid(v: &Value, key: &str) -> Option<u16> {
    v.int(key).and_then(|n| u16::try_from(n).ok())
}

impl TermRecord {
    pub(crate) fn parse(v: &Value) -> Option<Self> {
        Some(TermRecord {
            address: v.text("address")?,
            title: v.text("title"),
            status: v.text("status").or_else(|| v.at("status").text("status")),
            finished: v.at("state").as_str() == Some("finished"),
            cols: grid(v, "cols").unwrap_or(80),
            rows: grid(v, "rows").unwrap_or(24),
            foreground: v.at("foreground").text("name"),
            cwd: v.text("cwd"),
            agent_title: v
                .text("agent_title")
                .or_else(|| v.at("report").text("title")),
        })
    }
}

/// `#rrggbb` as opaque ARGB.
pub(crate) fn parse_color(hex: Option<&str>) -> Option<u32> {
    let digits = hex.map(|h| h.strip_prefix('#').unwrap_or(h))?;
    if digits.len() != 6 {
        return None;
    }
    u32::from_str_radix(digits, 16)
        .ok()
        .map(|c| 0xff00_0000 | c)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::json;

    pub(crate) fn thread(v: Value) -> Thread {
        let route = Route {
            core_id: "core",
            peer_alias: None,
            conn_id: "conn",
            machine_name: "Test host",
        };
        parse_thread(&v, &route).unwrap().0
    }

    #[test]
    fn a_thread_awaiting_its_helpers_keeps_its_other_actions() {
        use ThreadAction::*;
        let idle = json!({"id": "t", "unread": true, "children": {"working": 1}});
        let with = |extra: Value| {
            let mut v = idle.clone();
            v.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            thread(v).session
        };
        assert_eq!(
            with(json!({})).actions,
            [Pin, Snooze, Settle, MarkRead, Rename]
        );
        assert_eq!(with(json!({})).await_action, Some(AwaitChildren));
        let waiting = with(json!({"isWorkingEffective": true, "awaitingChildrenSince": 1}));
        assert_eq!(waiting.await_action, Some(StopAwaiting));
        for blocked in [
            json!({"residency": "unloaded"}),
            json!({"children": {"working": 1, "attention": 1}}),
            json!({"ownActivity": "failed"}),
            json!({"shelf": "pinned"}),
        ] {
            assert_eq!(with(blocked.clone()).await_action, None, "{blocked}");
        }
    }

    // Guards: W6, W7
    #[test]
    fn the_asking_helper_is_the_one_the_daemon_names_or_the_only_match() {
        let asking = |source: Value, statuses: [&str; 2]| {
            let mut attention =
                json!({"kind": "pending_approval", "urgencyRank": 6, "elevatesInActive": true});
            attention
                .as_object_mut()
                .unwrap()
                .extend(source.as_object().unwrap().clone());
            let items = json!([{"address": "a", "status": statuses[0]}, {"address": "b", "status": statuses[1]}]);
            let v = json!({"id": "t", "primaryAttention": attention, "children": {"items": items}});
            thread(v).session.asking_helper
        };
        let (busy, asks) = ("working", "pending_approval");
        let named = |address: &str| json!({"source": "child", "childAddress": address});
        assert_eq!(asking(named("b"), [asks, asks]).as_deref(), Some("b"));
        assert_eq!(asking(named("gone"), [asks, busy]), None);
        assert_eq!(
            asking(json!({"source": "child"}), [busy, asks]).as_deref(),
            Some("b")
        );
        assert_eq!(asking(json!({"source": "child"}), [asks, asks]), None);
        assert_eq!(
            asking(json!({}), [busy, asks]),
            None,
            "the thread itself asks"
        );
    }

    #[test]
    fn a_report_changes_only_with_what_the_daemon_says() {
        let report = |machine_name: &str, updated: i64| {
            let route = Route {
                core_id: "core",
                peer_alias: None,
                conn_id: machine_name,
                machine_name,
            };
            parse_thread(&json!({"id": "t", "updatedAt": updated}), &route)
                .unwrap()
                .0
                .session
                .report
        };
        assert_eq!(report("a", 1), report("b", 1));
        assert_ne!(report("a", 1), report("a", 2));
    }

    #[test]
    fn age_counts_from_when_the_thread_began_to_wait() {
        let age = |attention: Value| {
            thread(json!({"id": "t", "lastActivityAt": 5, "primaryAttention": attention}))
                .session
                .age_since
        };
        assert_eq!(
            age(json!({"kind": "failed", "elevatesInActive": true, "sinceMs": 3})),
            3
        );
        assert_eq!(age(json!({"kind": "failed", "elevatesInActive": true})), 5);
        assert_eq!(
            age(json!({"kind": "failed", "elevatesInActive": false, "sinceMs": 3})),
            5
        );
    }

    #[test]
    fn only_a_color_with_six_digits_counts() {
        assert_eq!(parse_color(Some("#0a0B0c")), Some(0xff0a0b0c));
        assert_eq!(parse_color(Some("#fff")), None);
        assert_eq!(parse_color(None), None);
    }
}
