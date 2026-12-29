//! What one machine reported: herdr-core terminals and documents, and herdr-keepd state.
//!
//! Snapshots and events reach the phone in any order. Everything is applied under one
//! lock, and events that arrive while a snapshot is on its way are replayed over it.

use std::cmp;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};

use serde_json::Value;
use tokio::sync::Notify;

use crate::machine::Machine;
use crate::model::{Json, TabLayout, TermRecord, entries, grid, parse_layouts};

/// Called from core threads after the state changed.
#[uniffi::export(with_foreign)]
pub trait StateListener: Send + Sync {
    fn on_changed(&self);
}

#[derive(uniffi::Record, Clone, Copy, Debug, PartialEq, Eq)]
pub struct GridSize {
    pub cols: u16,
    pub rows: u16,
}

/// One machine's part of herdr-keepd's state.
#[derive(Clone, Debug, Default)]
pub(crate) struct KeepMachine {
    /// Everything except the sessions.
    pub facts: Arc<Value>,
    /// tab id → session view, in the daemon's order.
    pub sessions: Vec<(String, Arc<Value>)>,
}

impl KeepMachine {
    fn parse(mut v: Value) -> Self {
        let sessions = match v.get_mut("sessions").map(Value::take) {
            Some(Value::Object(m)) => m.into_iter().map(|(k, s)| (k, Arc::new(s))).collect(),
            _ => Vec::new(),
        };
        KeepMachine {
            facts: Arc::new(v),
            sessions,
        }
    }

    pub(crate) fn session(&self, id: &str) -> Option<&Arc<Value>> {
        self.sessions.iter().find(|(k, _)| k == id).map(|(_, v)| v)
    }

    fn put(&mut self, id: &str, view: Arc<Value>) {
        match self.sessions.iter_mut().find(|(k, _)| k == id) {
            Some((_, old)) => *old = view,
            None => self.sessions.push((id.to_owned(), view)),
        }
    }
}

#[derive(Clone, Default)]
pub(crate) struct Snapshot {
    pub local_core_id: Option<String>,
    /// core id → herdr-keepd's view of that machine, in the daemon's order.
    pub keep: Vec<(String, KeepMachine)>,
    /// core id → its alias on this machine; None for the machine itself.
    pub aliases: HashMap<String, Option<String>>,
    pub names: HashMap<String, String>,
    /// Peers that herdr-keepd cannot use now.
    pub broken_peers: Vec<String>,
    /// terminal address, as this machine sees it → record.
    pub terminals: HashMap<String, TermRecord>,
    /// core id → the tabs of its herdr-app document.
    pub layouts: HashMap<String, Arc<Vec<TabLayout>>>,
}

impl Snapshot {
    pub(crate) fn keep_machine(&self, core: &str) -> Option<&KeepMachine> {
        self.keep.iter().find(|(id, _)| id == core).map(|(_, m)| m)
    }

    /// Whether this machine reaches `core`, and under which alias.
    pub(crate) fn alias(&self, core: &str) -> Option<Option<&str>> {
        if self.local_core_id.as_deref() == Some(core) {
            return Some(None);
        }
        self.aliases.get(core)?.as_deref().map(Some)
    }
}

#[derive(Default)]
struct Inner {
    snap: Arc<Snapshot>,
    /// core id → the last sequenced change applied.
    seq: HashMap<Option<String>, i64>,
    /// Events since a snapshot was requested; None when none is on its way.
    held: Option<Vec<Value>>,
    /// Aliases whose herdr-app document changed before a snapshot named their core.
    /// Kept with the number of the change until a read that began after it.
    unnamed_docs: HashMap<String, u64>,
    /// How many such changes there were.
    unnamed_changes: u64,
    /// Which connection reads the snapshots; each new one has the next number.
    follower: u64,
}

/// A herdr-app document that changed: read it again.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub(crate) struct DocTarget {
    pub core_id: String,
    pub alias: Option<String>,
}

/// Survives reconnects: every `Machine` of one saved machine reports into the same state.
#[derive(uniffi::Object)]
pub struct MachineState {
    /// The name the user gave this machine.
    label: String,
    listener: Arc<dyn StateListener>,
    inner: Mutex<Inner>,
    /// Asks for a new keepd snapshot. Requests during one snapshot add up to one more.
    pub(crate) refresh: Notify,
    /// herdr-keepd answered on this machine before.
    pub(crate) keepd_seen: AtomicBool,
    /// The connection that reports into this state now.
    pub(crate) active: Mutex<Weak<Machine>>,
}

fn is_broken(peer: &Value) -> bool {
    peer.flag("protocol_mismatch") == Some(true)
        || peer.at("error_code").as_str() == Some("not_installed")
        || matches!(
            peer.at("state").as_str(),
            Some("not_installed" | "unreachable" | "offline" | "reconnecting" | "disconnected")
        )
}

impl MachineState {
    pub(crate) fn snapshot(&self) -> Arc<Snapshot> {
        self.inner.lock().unwrap().snap.clone()
    }

    /// Change the state, then tell the listener outside the lock.
    fn update<R>(&self, change: impl FnOnce(&mut Inner) -> R) -> R {
        let result = change(&mut self.inner.lock().unwrap());
        self.listener.on_changed();
        result
    }

    pub(crate) fn set_local_core(&self, id: &str) {
        self.update(|s| Arc::make_mut(&mut s.snap).local_core_id = Some(id.to_owned()));
    }

    // --- herdr-core ---

    pub(crate) fn apply_hc_event(&self, v: &Value) -> Option<DocTarget> {
        let params = v.at("params");
        match v.at("method").as_str() {
            Some("snapshot" | "missed") => {
                let terminals = params
                    .list("terminals")
                    .iter()
                    .filter_map(TermRecord::parse)
                    .map(|t| (t.address.clone(), t))
                    .collect();
                self.update(|s| Arc::make_mut(&mut s.snap).terminals = terminals);
                None
            }
            Some("event") => {
                let data = params.at("data");
                let kind = params.at("type").as_str()?;
                if kind == "doc" {
                    if data.at("name").as_str() != Some("herdr-app") {
                        return None;
                    }
                    let alias = params.text("machine");
                    let mut s = self.inner.lock().unwrap();
                    let core_id = match &alias {
                        Some(name) => {
                            let known = s.snap.aliases.iter().find(|(_, a)| **a == alias);
                            let core = known.map(|(core, _)| core.clone());
                            if core.is_none() {
                                s.unnamed_changes += 1;
                                let change = s.unnamed_changes;
                                s.unnamed_docs.insert(name.clone(), change);
                            }
                            core
                        }
                        None => s.snap.local_core_id.clone(),
                    }?;
                    return Some(DocTarget { core_id, alias });
                }
                self.apply_terminal_event(kind, params.at("terminal").as_str()?, data);
                None
            }
            _ => None,
        }
    }

    fn apply_terminal_event(&self, kind: &str, address: &str, data: &Value) {
        if !matches!(
            kind,
            "created"
                | "restarted"
                | "removed"
                | "finished"
                | "status"
                | "title"
                | "size"
                | "foreground"
        ) {
            return;
        }
        self.update(|s| {
            let terminals = &mut Arc::make_mut(&mut s.snap).terminals;
            match kind {
                "created" | "restarted" => {
                    if let Some(t) = TermRecord::parse(data) {
                        terminals.insert(address.to_owned(), t);
                    }
                    return;
                }
                "removed" => {
                    terminals.remove(address);
                    return;
                }
                _ => {}
            }
            let Some(t) = terminals.get_mut(address) else {
                return;
            };
            match kind {
                "finished" => t.finished = true,
                "status" => t.status = data.text("status"),
                "title" => t.title = data.text("title"),
                "foreground" => t.foreground = data.text("name"),
                _ => {
                    t.cols = grid(data, "cols").unwrap_or(t.cols);
                    t.rows = grid(data, "rows").unwrap_or(t.rows);
                }
            }
        });
    }

    pub(crate) fn set_doc(&self, core: &str, doc: &Value) {
        let layouts = Arc::new(parse_layouts(doc));
        self.update(|s| {
            Arc::make_mut(&mut s.snap)
                .layouts
                .insert(core.to_owned(), layouts)
        });
    }

    /// Take before reading a peer's document, for `doc_was_read`.
    pub(crate) fn unnamed_changes(&self) -> u64 {
        self.inner.lock().unwrap().unnamed_changes
    }

    /// The document at `alias` was read. Changes after `began` still need a read.
    pub(crate) fn doc_was_read(&self, alias: &str, began: u64) {
        let mut s = self.inner.lock().unwrap();
        s.unnamed_docs
            .retain(|a, change| a != alias || *change > began);
    }

    /// The peers' documents to read after a snapshot: those never read, and those that
    /// changed before it named their core.
    pub(crate) fn unread_docs(&self) -> Vec<DocTarget> {
        let s = self.inner.lock().unwrap();
        s.snap
            .aliases
            .iter()
            .filter_map(|(core, alias)| {
                let alias = alias.as_ref()?;
                let changed = s.unnamed_docs.contains_key(alias);
                (changed || !s.snap.layouts.contains_key(core)).then(|| DocTarget {
                    core_id: core.clone(),
                    alias: Some(alias.clone()),
                })
            })
            .collect()
    }

    // --- herdr-keepd ---

    /// Become the one connection that reads snapshots, and return its number; None when it is
    /// already `retired`. What the last one held back still counts in its own sequence, but a
    /// restarted daemon may count from the start again.
    pub(crate) fn follow(&self, retired: &AtomicBool) -> Option<u64> {
        self.update_keep(|s| {
            if retired.load(Ordering::SeqCst) {
                return (None, false);
            }
            let refresh = s.held.is_some() && self.finish(s, None);
            s.seq.clear();
            s.follower += 1;
            (Some(s.follower), refresh)
        })
    }

    /// Hold events back until `end_snapshot`.
    pub(crate) fn begin_snapshot(&self, follower: u64) {
        let mut s = self.inner.lock().unwrap();
        if s.follower == follower {
            s.held = Some(Vec::new());
        }
    }

    /// Replace the state, then apply what happened while the snapshot was on its way. None when
    /// it could not be read. Ignored when it already ended or another connection follows now.
    pub(crate) fn end_snapshot(&self, follower: u64, snapshot: Option<Value>) {
        self.update_keep(|s| {
            let current = s.follower == follower && s.held.is_some();
            ((), current && self.finish(s, snapshot))
        });
    }

    /// Like `update`, and asks for a new snapshot if the change says so.
    fn update_keep<R>(&self, change: impl FnOnce(&mut Inner) -> (R, bool)) -> R {
        let (result, refresh) = self.update(change);
        if refresh {
            self.refresh.notify_one();
        }
        result
    }

    /// True when only a new snapshot can tell what the state is.
    fn finish(&self, s: &mut Inner, snapshot: Option<Value>) -> bool {
        let held = s.held.take().unwrap_or_default();
        let replaced = snapshot.is_some();
        if let Some(v) = snapshot {
            self.install(s, v);
        }
        let mut refresh = false;
        for event in held {
            refresh |= apply_keep_event(s, event, replaced);
        }
        refresh
    }

    fn install(&self, s: &mut Inner, mut v: Value) {
        let local = v.text("local_core_id");
        let machines: Vec<Value> = match v.get_mut("machines").map(Value::take) {
            Some(Value::Array(list)) => list,
            Some(Value::Object(map)) => map.into_iter().map(|(_, m)| m).collect(),
            _ => Vec::new(),
        };
        let snap = Arc::make_mut(&mut s.snap);
        s.seq.clear();
        snap.keep.clear();
        snap.aliases.clear();
        snap.names.clear();
        snap.broken_peers.clear();
        for m in machines {
            let Some(core) = m.text("core_id") else {
                continue;
            };
            s.seq
                .insert(Some(core.clone()), m.int("head_seq").unwrap_or(0));
            let is_local = local.as_deref() == Some(&core);
            let alias = if is_local { None } else { m.text("machine") };
            snap.aliases.insert(core.clone(), alias);
            snap.keep.retain(|(id, _)| *id != core); // The last one of a core counts.
            snap.keep.push((core, KeepMachine::parse(m)));
        }
        for peer in v.list("peers") {
            let Some(core) = peer.text("core_id") else {
                continue;
            };
            let name = peer.text("name").or_else(|| peer.text("alias"));
            if local.as_deref() != Some(&core) {
                let alias = snap.aliases.entry(core.clone()).or_default();
                if alias.is_none() {
                    *alias = name.clone();
                }
            }
            snap.broken_peers.retain(|id| *id != core);
            if is_broken(peer) {
                snap.broken_peers.push(core.clone());
            }
            let name = name.unwrap_or_else(|| core.chars().take(8).collect());
            snap.names.insert(core, name);
        }
        if let Some(local) = local {
            // The machine you added is named by you; peers keep their own names.
            snap.names.insert(local.clone(), self.label.clone());
            snap.local_core_id = Some(local);
        }
    }

    pub(crate) fn on_keep_event(&self, event: Value) {
        let refresh = {
            let mut s = self.inner.lock().unwrap();
            if let Some(held) = &mut s.held {
                held.push(event);
                return;
            }
            apply_keep_event(&mut s, event, false)
        };
        self.listener.on_changed();
        if refresh {
            self.refresh.notify_one();
        }
    }
}

/// Which view of a session the daemon built first. `Equal` also when the views do not tell: a
/// `liveEpoch` below 1e12 is from an older daemon, which counts from zero at every start.
fn view_order(a: &Value, b: &Value) -> cmp::Ordering {
    let number = |v: &Value, key| v.int(key).unwrap_or(0);
    let epochs = (number(a, "liveEpoch"), number(b, "liveEpoch"));
    let by_epoch = if epochs.0.min(epochs.1) < 1_000_000_000_000 {
        cmp::Ordering::Equal
    } else {
        epochs.0.cmp(&epochs.1)
    };
    number(a, "revision")
        .cmp(&number(b, "revision"))
        .then(by_epoch)
}

/// Apply one event. True when only a new snapshot can tell what the state is.
/// `replayed`: the event arrived while the snapshot now installed was on its way.
fn apply_keep_event(s: &mut Inner, mut v: Value, replayed: bool) -> bool {
    let name = v.text("event");
    let outer_core = v.text("core_id");
    let mut data = v.get_mut("data").map(Value::take).unwrap_or_default();
    let core = data.text("core_id").or(outer_core);
    let seq = data.int("seq");
    let last = s.seq.get(&core).copied();
    if let (Some(seq), Some(last)) = (seq, last)
        && seq <= last
    {
        return false; // The snapshot has it.
    }
    let removed = match name.as_deref() {
        Some("session.upserted") => false,
        Some("session.removed") => true,
        Some("heartbeat") | None => return false,
        Some(_) => return true,
    };
    let gap = seq.is_some_and(|n| Some(n - 1) != last);
    let snap = Arc::make_mut(&mut s.snap);
    let machine = snap
        .keep
        .iter_mut()
        .find(|(id, _)| Some(id) == core.as_ref())
        .map(|(_, m)| m);
    let (Some(machine), false) = (machine, gap) else {
        return true;
    };
    if removed {
        let Some(id) = data.text("tab_id") else {
            return false;
        };
        // Every deletion has a number. Its repeat without one can come after the id is in use again.
        if seq.is_none() && machine.session(&id).is_some() {
            return true;
        }
        machine.sessions.retain(|(k, _)| *k != id);
    } else {
        let session = data.get_mut("session").map(Value::take).unwrap_or_default();
        if !session.is_object() {
            return true;
        }
        let Some(id) = session.text("id") else {
            return false;
        };
        let known = machine.session(&id);
        let order = known.map(|k| view_order(&session, k));
        let older = order.is_some_and(cmp::Ordering::is_lt);
        if seq.is_none() {
            if older {
                return false;
            }
            // Creating a session always has a number, so this one is most likely deleted.
            let Some(known) = known else {
                return true;
            };
            // An order that the views do not tell: only the daemon knows which is newer.
            if replayed && order.is_some_and(cmp::Ordering::is_eq) {
                return **known != session;
            }
        }
        if !older {
            machine.put(&id, Arc::new(session));
        }
    }
    if let Some(seq) = seq {
        s.seq.insert(core, seq);
    }
    false
}

#[uniffi::export]
impl MachineState {
    #[uniffi::constructor]
    pub fn new(label: String, listener: Arc<dyn StateListener>) -> Arc<Self> {
        Arc::new(MachineState {
            label,
            listener,
            inner: Mutex::default(),
            refresh: Notify::new(),
            keepd_seen: AtomicBool::new(false),
            active: Mutex::default(),
        })
    }

    pub fn local_core_id(&self) -> Option<String> {
        self.snapshot().local_core_id.clone()
    }

    /// The size of a terminal, by its address on this machine. None when there is no such terminal.
    pub fn terminal_size(&self, address: String) -> Option<GridSize> {
        self.snapshot().terminals.get(&address).map(|t| GridSize {
            cols: t.cols,
            rows: t.rows,
        })
    }

    /// Whether `address` is a terminal of machine `core_id` on this connection.
    pub fn has_terminal(&self, core_id: String, address: String) -> bool {
        let snap = self.snapshot();
        let alias = address.split_once('/').map(|(alias, _)| alias);
        snap.terminals.contains_key(&address)
            && (snap.local_core_id.as_ref() == Some(&core_id)
                || alias.is_some() && snap.alias(&core_id) == Some(alias))
    }

    /// Report what a machine would send, as JSON: the terminals herdr-core lists, the
    /// herdr-app document of each core id, and the answer to `state.snapshot`. App tests
    /// play a machine with it.
    pub fn play(&self, terminals: String, docs: HashMap<String, String>, keep: String) {
        let parse = |text: &str| serde_json::from_str::<Value>(text).expect("JSON");
        let keep = parse(&keep);
        if let Some(core) = keep.text("local_core_id") {
            self.set_local_core(&core);
        }
        self.apply_hc_event(&serde_json::json!({
            "method": "snapshot", "params": {"terminals": parse(&terminals)},
        }));
        for (core, doc) in docs {
            self.set_doc(&core, &parse(&doc));
        }
        self.update_keep(|s| ((), self.finish(s, Some(keep))));
    }
}

pub(crate) fn facts<'a>(
    m: &'a KeepMachine,
    key: &str,
) -> impl Iterator<Item = (&'a String, &'a Value)> {
    entries(m.facts.at(key))
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use serde_json::json;

    pub(crate) struct Quiet;
    impl StateListener for Quiet {
        fn on_changed(&self) {}
    }

    pub(crate) fn state() -> Arc<MachineState> {
        MachineState::new("Mine".into(), Arc::new(Quiet))
    }

    pub(crate) fn begin(s: &MachineState) {
        let follower = s.inner.lock().unwrap().follower;
        s.begin_snapshot(follower);
    }
    /// An answer of the daemon, whether or not it was asked for.
    pub(crate) fn end(s: &MachineState, snapshot: Option<Value>) {
        s.update_keep(|inner| ((), s.finish(inner, snapshot)));
    }

    fn session(id: &str, title: &str, revision: i64) -> Value {
        json!({"id": id, "title": title, "revision": revision})
    }

    fn answer(s: &MachineState, head: i64, sessions: &[Value]) {
        let views: serde_json::Map<_, _> = sessions
            .iter()
            .map(|v| (v.text("id").unwrap(), v.clone()))
            .collect();
        end(
            s,
            Some(json!({
                "local_core_id": "core", "peers": [],
                "machines": {"core": {"core_id": "core", "head_seq": head, "sessions": views}},
            })),
        );
    }

    fn event(s: &MachineState, name: &str, mut data: Value, seq: Option<i64>) {
        data["core_id"] = json!("core");
        data["seq"] = json!(seq);
        s.on_keep_event(json!({"type": "event", "event": name, "data": data}));
    }
    fn upserted(s: &MachineState, view: Value, seq: Option<i64>) {
        event(s, "session.upserted", json!({"session": view}), seq);
    }
    fn removed(s: &MachineState, id: &str, seq: Option<i64>) {
        event(s, "session.removed", json!({"tab_id": id}), seq);
    }

    fn threads(s: &MachineState) -> Vec<(String, String)> {
        let snap = s.snapshot();
        let machine = snap.keep_machine("core").unwrap();
        machine
            .sessions
            .iter()
            .map(|(id, v)| (id.clone(), v.text("title").unwrap()))
            .collect()
    }
    fn expect(s: &MachineState, wanted: &[(&str, &str)]) {
        let wanted: Vec<_> = wanted
            .iter()
            .map(|(a, b)| (a.to_string(), b.to_string()))
            .collect();
        assert_eq!(threads(s), wanted);
    }
    /// Whether a new snapshot was asked for since the last call.
    async fn asked(s: &MachineState) -> bool {
        tokio::time::timeout(std::time::Duration::ZERO, s.refresh.notified())
            .await
            .is_ok()
    }

    fn connected() -> Arc<MachineState> {
        let s = state();
        begin(&s);
        answer(&s, 10, &[session("a", "A", 5)]);
        s
    }

    // Guards: I3
    #[tokio::test]
    async fn changes_during_a_snapshot_survive_it() {
        let s = connected();
        begin(&s);
        upserted(&s, session("b", "B", 1), Some(11));
        upserted(&s, session("a", "A live", 6), None);
        removed(&s, "c", Some(12));
        answer(&s, 10, &[session("a", "A", 5), session("c", "C", 1)]);
        expect(&s, &[("a", "A live"), ("b", "B")]);
        assert!(!asked(&s).await);
    }

    // Guards: I3
    #[tokio::test]
    async fn changes_the_snapshot_already_has_are_ignored() {
        let s = connected();
        upserted(&s, session("a", "old", 4), Some(10));
        upserted(&s, session("a", "old", 4), None);
        removed(&s, "a", Some(9));
        expect(&s, &[("a", "A")]);
        assert!(!asked(&s).await);
    }

    // Guards: I3
    #[tokio::test]
    async fn removals_count_in_the_sequence_and_a_gap_asks_again() {
        let s = connected();
        removed(&s, "a", Some(11));
        upserted(&s, session("b", "B", 1), Some(12));
        expect(&s, &[("b", "B")]);
        assert!(!asked(&s).await);
        removed(&s, "b", Some(14)); // 13 is missing.
        expect(&s, &[("b", "B")]);
        assert!(asked(&s).await);
    }

    // Guards: I3
    #[tokio::test]
    async fn a_restarted_daemon_may_count_from_the_start() {
        let s = connected();
        s.follow(&AtomicBool::new(false));
        begin(&s);
        upserted(&s, session("b", "B", 1), Some(3));
        answer(&s, 2, &[session("a", "A", 1)]);
        expect(&s, &[("a", "A"), ("b", "B")]);
    }

    #[tokio::test]
    async fn a_live_removal_older_than_the_snapshot_asks_again() {
        let s = connected();
        begin(&s);
        removed(&s, "a", None);
        answer(&s, 11, &[session("a", "A again", 1)]);
        expect(&s, &[("a", "A again")]);
        assert!(asked(&s).await);
    }

    // Guards: I3
    #[tokio::test]
    async fn a_live_update_older_than_the_snapshot_does_not_undo_it() {
        let s = connected();
        begin(&s);
        upserted(&s, session("a", "A old", 5), None);
        upserted(&s, session("gone", "Gone", 1), None);
        answer(&s, 12, &[session("a", "A new", 5)]);
        expect(&s, &[("a", "A new")]);
        assert!(asked(&s).await);
        begin(&s);
        answer(&s, 12, &[session("a", "A new", 5)]);
        assert!(!asked(&s).await);
    }

    // Guards: I3
    #[tokio::test]
    async fn a_live_update_does_not_bring_a_deleted_session_back() {
        let s = connected();
        removed(&s, "a", Some(11));
        upserted(&s, session("a", "A old", 5), None);
        expect(&s, &[]);
        assert!(asked(&s).await);
        // Created again, with a revision that starts over.
        upserted(&s, session("a", "A again", 1), Some(12));
        expect(&s, &[("a", "A again")]);
        assert!(!asked(&s).await);
    }

    // Guards: I3
    #[tokio::test]
    async fn views_of_one_revision_are_ordered_by_their_epoch() {
        let view = |title: &str, epoch: i64| {
            let mut v = session("a", title, 5);
            v["liveEpoch"] = json!(epoch);
            v
        };
        const CLOCK: i64 = 1_800_000_000_000;
        let s = connected();
        begin(&s);
        upserted(&s, view("older", CLOCK), None);
        upserted(&s, view("newer", CLOCK + 2), None);
        answer(&s, 10, &[view("read", CLOCK + 1)]);
        expect(&s, &[("a", "newer")]);
        assert!(!asked(&s).await);

        // Without a snapshot on its way, and with a number.
        upserted(&s, view("older", CLOCK), None);
        upserted(&s, view("older", CLOCK), Some(11));
        expect(&s, &[("a", "newer")]);
        upserted(&s, view("next", CLOCK + 3), Some(12));
        expect(&s, &[("a", "next")]);
        assert!(!asked(&s).await);

        // An older daemon counts from zero after each start.
        upserted(&s, view("counted", 500), None);
        upserted(&s, view("restarted", 1), None);
        expect(&s, &[("a", "restarted")]);

        // The repeat of an earlier deletion, after the id came into use again.
        removed(&s, "a", None);
        expect(&s, &[("a", "restarted")]);
        assert!(asked(&s).await);
    }

    #[tokio::test]
    async fn events_are_not_lost_when_a_snapshot_fails() {
        let s = connected();
        begin(&s);
        upserted(&s, session("b", "B", 1), Some(11));
        end(&s, None);
        expect(&s, &[("a", "A"), ("b", "B")]);
    }

    #[tokio::test]
    async fn events_are_not_lost_when_a_connection_gives_its_snapshot_up() {
        let s = connected();
        let on = AtomicBool::new(false);
        let old = s.follow(&on).unwrap();
        s.begin_snapshot(old);
        answer(&s, 10, &[session("a", "A", 5)]);
        s.begin_snapshot(old);
        upserted(&s, session("b", "B", 1), Some(11));
        // Another connection takes over before the old one could let go.
        let new = s.follow(&on).unwrap();
        expect(&s, &[("a", "A"), ("b", "B")]);
        s.begin_snapshot(new);
        upserted(&s, session("c", "C", 1), Some(3));
        s.begin_snapshot(old);
        s.end_snapshot(old, Some(json!({"machines": []})));
        assert_eq!(s.follow(&AtomicBool::new(true)), None);
        expect(&s, &[("a", "A"), ("b", "B")]);
        let machine =
            json!({"core_id": "core", "head_seq": 2, "sessions": {"a": session("a", "A", 5)}});
        s.end_snapshot(new, Some(json!({"machines": [machine]})));
        expect(&s, &[("a", "A"), ("c", "C")]);
    }

    #[tokio::test]
    async fn other_events_ask_for_one_new_snapshot() {
        let s = connected();
        event(&s, "heartbeat", json!({}), None);
        assert!(!asked(&s).await);
        event(&s, "state.patch", json!({}), Some(11));
        event(&s, "state.patch", json!({}), Some(12));
        assert!(asked(&s).await);
        assert!(!asked(&s).await);
    }

    #[test]
    fn terminal_events_change_only_known_terminals() {
        let s = state();
        let hc = |v: Value| s.apply_hc_event(&v);
        hc(
            json!({"method": "snapshot", "params": {"terminals": [{"address": "t1", "cols": 100, "rows": 30}]}}),
        );
        let event = |kind: &str, address: &str, data: Value| {
            s.apply_hc_event(&json!({"method": "event", "params": {"type": kind, "terminal": address, "data": data}}))
        };
        event("size", "t1", json!({"cols": 90}));
        event("size", "t2", json!({"cols": 90}));
        event("finished", "t1", json!({}));
        assert_eq!(
            s.terminal_size("t1".into()),
            Some(GridSize { cols: 90, rows: 30 })
        );
        assert_eq!(s.terminal_size("t2".into()), None);
        assert!(s.snapshot().terminals["t1"].finished);
        event("removed", "t1", json!({}));
        assert_eq!(s.terminal_size("t1".into()), None);
    }

    fn doc_changed(s: &MachineState, machine: Value, name: &str) -> Option<DocTarget> {
        s.apply_hc_event(&json!({"method": "event", "params": {"type": "doc", "machine": machine, "data": {"name": name}}}))
    }
    fn target(core: &str, alias: Option<&str>) -> DocTarget {
        DocTarget {
            core_id: core.into(),
            alias: alias.map(Into::into),
        }
    }
    fn peer_known_as(s: &MachineState, alias: &str) {
        end(
            s,
            Some(json!({
                "local_core_id": "hub", "machines": [{"core_id": "hub"}, {"core_id": "p", "machine": alias}],
            })),
        );
    }

    #[test]
    fn a_changed_document_names_the_machine_it_is_on() {
        let s = state();
        peer_known_as(&s, "box");
        let doc = |machine, name| doc_changed(&s, machine, name);
        assert_eq!(doc(Value::Null, "herdr-app"), Some(target("hub", None)));
        assert_eq!(
            doc(json!("box"), "herdr-app"),
            Some(target("p", Some("box")))
        );
        assert_eq!(doc(Value::Null, "other"), None);
    }

    #[test]
    fn a_document_of_an_unknown_peer_waits_for_the_snapshot_that_names_it() {
        let s = state();
        let read = |alias, began| {
            s.set_doc("p", &json!({}));
            s.doc_was_read(alias, began);
        };
        s.set_local_core("hub");
        assert_eq!(doc_changed(&s, json!("box"), "herdr-app"), None);
        peer_known_as(&s, "box");
        assert_eq!(s.unread_docs(), [target("p", Some("box"))]);
        read("box", s.unnamed_changes());
        assert_eq!(s.unread_docs(), []);

        // A peer that was read before, under a name that no snapshot had yet.
        assert_eq!(doc_changed(&s, json!("renamed"), "herdr-app"), None);
        assert_eq!(s.unread_docs(), []);
        peer_known_as(&s, "renamed");
        assert_eq!(s.unread_docs(), [target("p", Some("renamed"))]);
        // The read failed or its connection was lost: the next snapshot asks again.
        peer_known_as(&s, "renamed");
        assert_eq!(s.unread_docs(), [target("p", Some("renamed"))]);
        read("renamed", s.unnamed_changes());
        assert_eq!(s.unread_docs(), []);
    }

    #[test]
    fn a_read_does_not_settle_a_document_change_after_it_began() {
        let s = state();
        peer_known_as(&s, "box");
        let began = s.unnamed_changes();
        end(&s, Some(json!({"local_core_id": "hub"})));
        assert_eq!(doc_changed(&s, json!("box"), "herdr-app"), None);
        peer_known_as(&s, "box");
        s.set_doc("p", &json!({}));
        s.doc_was_read("box", began);
        assert_eq!(s.unread_docs(), [target("p", Some("box"))]);
    }
}
