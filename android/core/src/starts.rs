//! The threads this client started: what is remembered of them, and taking the last one back.

use std::sync::{Mutex, MutexGuard, PoisonError};

use crate::commands::{NewThread, ThreadMode};
use crate::launch::{Launch, spot};

/// How long a start is offered to be taken back.
const OFFER_MS: i64 = 10_000;

/// A thread that was started here.
#[derive(uniffi::Record, Clone, Debug, PartialEq, Eq)]
pub struct StartedThread {
    /// The key of its `Session`.
    pub key: String,
    pub core_id: String,
    pub tab_id: String,
    /// The thread that was open.
    pub from: Option<String>,
    /// On the clock that `can_take_back` is asked with.
    pub at: i64,
}

struct Start {
    key: String,
    launch: Launch,
    /// What its place had until then.
    before: Option<Launch>,
}

#[derive(Default)]
struct Log {
    /// The last start first; each place is listed once.
    launches: Vec<Launch>,
    last: Option<Start>,
    /// Starts whose threads are being deleted.
    taking_back: Vec<Start>,
}

/// The client saves `launches` after every call, and passes them to `new` when it runs again.
#[derive(uniffi::Object)]
pub struct Starts {
    log: Mutex<Log>,
}

impl Starts {
    fn log(&self) -> MutexGuard<'_, Log> {
        self.log.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[uniffi::export]
impl Starts {
    #[uniffi::constructor]
    pub fn new(launches: Vec<Launch>) -> Self {
        let log = Log {
            launches,
            ..Log::default()
        };
        Self {
            log: Mutex::new(log),
        }
    }

    /// What to offer first next time. The last start is first, and each place is listed once.
    pub fn launches(&self) -> Vec<Launch> {
        self.log().launches.clone()
    }

    /// `Machine::new_thread` answered with `tab_id` for `thread`, while the thread `from` was open.
    /// `now`: milliseconds since 1970. `clock`: milliseconds on a clock that is never set, for `can_take_back`.
    pub fn started(
        &self,
        thread: NewThread,
        tab_id: String,
        from: Option<String>,
        now: i64,
        clock: i64,
    ) -> StartedThread {
        let mut log = self.log();
        let latest = log.launches.iter().map(|l| l.started_at).max();
        let launch = Launch {
            folder: match thread.mode {
                ThreadMode::Scratch => String::new(),
                _ => thread.folder,
            },
            agent: thread.agent,
            mode: thread.mode,
            // Later than all others, even if the clock was set back.
            started_at: latest.map_or(now, |l| now.max(l + 1)),
            core_id: thread.core_id,
        };
        let place = spot(&launch.core_id, &launch.folder);
        let mut known = log.launches.iter();
        let before = known
            .find(|l| spot(&l.core_id, &l.folder) == place)
            .cloned();
        let start = StartedThread {
            key: format!("{}/{tab_id}", launch.core_id),
            core_id: launch.core_id.clone(),
            tab_id,
            from,
            at: clock,
        };
        put(&mut log.launches, launch.clone());
        log.last = Some(Start {
            key: start.key.clone(),
            launch,
            before,
        });
        start
    }

    /// The user takes `start` back. Its settings are forgotten at once, so that the next start does not build on them.
    /// Then the client deletes the thread and reports the result to `taken_back`.
    pub fn take_back(&self, start: &StartedThread) {
        let mut log = self.log();
        if let Some(last) = log.last.take_if(|l| l.key == start.key) {
            // A later start at the same place stays.
            if let Some(at) = log.launches.iter().position(|l| *l == last.launch) {
                log.launches.remove(at);
                if let Some(before) = last.before.clone() {
                    put(&mut log.launches, before);
                }
            }
            log.taking_back.push(last);
        }
    }

    /// Whether the thread was deleted. If not, it still runs, and its settings are remembered again.
    pub fn taken_back(&self, start: &StartedThread, deleted: bool) {
        let mut log = self.log();
        if let Some(at) = log.taking_back.iter().position(|s| s.key == start.key) {
            let kept = log.taking_back.remove(at).launch;
            if deleted {
                return;
            }
            let Log {
                launches,
                last,
                taking_back,
            } = &mut *log;
            // Taking back a later start at this place leads here now.
            for later in last.iter_mut().chain(taking_back) {
                let l = &later.launch;
                let before = later.before.as_ref().map(|b| b.started_at);
                if spot(&l.core_id, &l.folder) == spot(&kept.core_id, &kept.folder)
                    && l.started_at > kept.started_at
                    && before.is_none_or(|b| b < kept.started_at)
                {
                    later.before = Some(kept.clone());
                }
            }
            put(launches, kept);
        }
    }
}

/// Adds `launch` in the order of time, unless its place has a later one.
pub(crate) fn put(launches: &mut Vec<Launch>, launch: Launch) {
    let place = spot(&launch.core_id, &launch.folder);
    let here = |l: &Launch| spot(&l.core_id, &l.folder) == place;
    if launches
        .iter()
        .any(|l| here(l) && l.started_at > launch.started_at)
    {
        return;
    }
    launches.retain(|l| !here(l));
    let older = |l: &Launch| l.started_at <= launch.started_at;
    let at = launches.iter().position(older).unwrap_or(launches.len());
    launches.insert(at, launch);
}

/// Whether to show the offer now. A client that was away for longer does not bring it up again.
#[uniffi::export]
pub fn can_take_back(start: &StartedThread, clock: i64) -> bool {
    (0..OFFER_MS).contains(&(clock - start.at))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn thread(folder: &str, agent: &str) -> NewThread {
        NewThread {
            core_id: "mac".into(),
            mode: ThreadMode::Local,
            folder: folder.into(),
            project_name: None,
            agent: agent.into(),
            branch: String::new(),
        }
    }

    /// Starts `agent` in `folder`; the tab is named after both.
    fn start(starts: &Starts, folder: &str, agent: &str, now: i64) -> StartedThread {
        let tab = format!("{folder}-{agent}");
        starts.started(thread(folder, agent), tab, None, now, now)
    }

    fn shown(starts: &Starts) -> Vec<String> {
        let launches = starts.launches().into_iter();
        launches
            .map(|l| format!("{} {}", l.folder, l.agent))
            .collect()
    }

    // Guards: W9
    #[test]
    fn taking_a_start_back_restores_only_its_own_place() {
        let starts = Starts::new(vec![]);
        for (now, folder) in ["/c", "/a", "/b"].into_iter().enumerate() {
            start(&starts, folder, "pi", now as i64);
        }
        let before = starts.launches();
        let mistake = start(&starts, "/a", "codex", 4);
        assert_eq!(shown(&starts), ["/a codex", "/b pi", "/c pi"]);
        starts.take_back(&mistake);
        assert_eq!(starts.launches(), before);
        // The thread could not be deleted.
        starts.taken_back(&mistake, false);
        assert_eq!(shown(&starts), ["/a codex", "/b pi", "/c pi"]);
    }

    // Guards: W9
    #[test]
    fn a_start_during_a_slow_deletion_never_restores_the_one_taken_back() {
        // A thread that could not be deleted still runs, whenever that turns out.
        for (deleted, early, left) in [
            (true, true, "/a pi"),
            (true, false, "/a pi"),
            (false, true, "/a codex"),
            (false, false, "/a codex"),
        ] {
            let starts = Starts::new(vec![]);
            start(&starts, "/a", "pi", 1);
            let first = start(&starts, "/a", "codex", 2);
            starts.take_back(&first);
            let second = start(&starts, "/a", "claude", 3);
            if early {
                starts.taken_back(&first, deleted);
                assert_eq!(shown(&starts), ["/a claude"], "the later start stays");
            }
            starts.take_back(&second);
            if !early {
                starts.taken_back(&first, deleted);
            }
            starts.taken_back(&second, true);
            assert_eq!(shown(&starts), [left]);
        }
    }

    #[test]
    fn the_last_start_is_first_even_if_the_clock_was_set_back() {
        let starts = Starts::new(vec![]);
        start(&starts, "/a", "pi", 100);
        start(&starts, "/b", "pi", 50);
        start(&starts, "/a/", "codex", 10);
        assert_eq!(shown(&starts), ["/a/ codex", "/b pi"]);
    }

    // Guards: W9
    #[test]
    fn an_old_start_is_not_offered_again() {
        let start = start(&Starts::new(vec![]), "/a", "pi", 1_000);
        assert!(can_take_back(&start, 1_000) && can_take_back(&start, 10_999));
        assert!(!can_take_back(&start, 11_000));
    }
}
