use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex as StdMutex, Weak};
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};

fn norm_worktree_key(raw: &str) -> String {
    let mut s = raw.trim().replace('\\', "/");
    while s.ends_with('/') && s.len() > 1 {
        if s.len() == 3 && s.as_bytes().get(1) == Some(&b':') {
            break;
        }
        s.pop();
    }
    #[cfg(windows)]
    {
        s.make_ascii_lowercase();
    }
    s
}

fn paths_overlap_or_same(a: &str, b: &str) -> bool {
    let an = norm_worktree_key(a);
    let bn = norm_worktree_key(b);
    if an.is_empty() || bn.is_empty() {
        return false;
    }
    an == bn || an.starts_with(&format!("{bn}/")) || bn.starts_with(&format!("{an}/"))
}

#[derive(Default)]
struct ReservationState {
    active_owners: HashSet<u64>,
    groups: HashMap<String, WorktreeReservationGroup>,
}

#[derive(Default)]
struct WorktreeReservationGroup {
    pending_count: usize,
    owner_slots: HashMap<Option<u64>, usize>,
    baseline_tab_ids: HashSet<String>,
    claimed_tab_ids: HashSet<String>,
    baseline_term_ids: HashSet<String>,
    claimed_term_ids: HashSet<String>,
}

/// Per-`tab_id` asynchronous mutex registry shared across `Hub`, `scheduler`,
/// and `reconciler` so compound layout/DB/terminal transitions serialize per tab
/// without re-entrant deadlocks or cross-tab blocking. Also tracks owner-scoped
/// 1-to-1 counting worktree acquisition reservations and in-flight removal roots.
#[derive(Default)]
pub struct TabLockRegistry {
    locks: StdMutex<HashMap<String, Weak<AsyncMutex<()>>>>,
    reservation_state: StdMutex<ReservationState>,
    removing_worktrees: StdMutex<HashSet<String>>,
}

/// Owned guard representing exclusive access to one `tab_id`.
#[derive(Debug)]
pub struct TabLockGuard {
    tab_id: String,
    _guard: OwnedMutexGuard<()>,
}

impl TabLockGuard {
    pub fn tab_id(&self) -> &str {
        &self.tab_id
    }
}

impl TabLockRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    fn get_or_insert_mutex(&self, tab_id: &str) -> Arc<AsyncMutex<()>> {
        let mut map = self.locks.lock().unwrap_or_else(|e| e.into_inner());
        if map.len() > 256 {
            map.retain(|_, w| w.strong_count() > 0);
        }
        if let Some(arc) = map.get(tab_id).and_then(Weak::upgrade) {
            return arc;
        }
        let arc = Arc::new(AsyncMutex::new(()));
        map.insert(tab_id.to_string(), Arc::downgrade(&arc));
        arc
    }

    /// Acquires the exclusive lock for `tab_id`, waiting if another operation holds it.
    pub async fn lock(&self, tab_id: &str) -> TabLockGuard {
        let mutex = self.get_or_insert_mutex(tab_id);
        let guard = mutex.lock_owned().await;
        TabLockGuard {
            tab_id: tab_id.to_string(),
            _guard: guard,
        }
    }

    /// Attempts to acquire the per-tab lock immediately without waiting.
    /// Used by background reconciliation loops so busy tabs skip cleanly instead of blocking.
    pub fn try_lock(&self, tab_id: &str) -> Option<TabLockGuard> {
        let mutex = self.get_or_insert_mutex(tab_id);
        mutex.try_lock_owned().ok().map(|guard| TabLockGuard {
            tab_id: tab_id.to_string(),
            _guard: guard,
        })
    }

    pub fn register_reservation_owner(&self, owner_id: u64) {
        self.reservation_state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active_owners
            .insert(owner_id);
    }

    pub fn release_worktree_reservations_for_owner(&self, owner_id: u64) {
        let mut st = self
            .reservation_state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        st.active_owners.remove(&owner_id);
        st.groups.retain(|_, group| {
            group.owner_slots.remove(&Some(owner_id));
            let remaining_slots: usize = group.owner_slots.values().sum();
            group.pending_count = group.pending_count.min(remaining_slots);
            group.pending_count > 0
        });
    }

    pub fn reserve_worktree(
        &self,
        canon_root: &str,
        owner_id: Option<u64>,
        baseline_tab_ids: HashSet<String>,
        baseline_term_ids: HashSet<String>,
    ) -> bool {
        let key = norm_worktree_key(canon_root);
        if key.is_empty() {
            return false;
        }
        let mut st = self
            .reservation_state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if let Some(id) = owner_id {
            if !st.active_owners.contains(&id) {
                return false;
            }
        }
        let group = st.groups.entry(key).or_default();
        group.pending_count += 1;
        *group.owner_slots.entry(owner_id).or_insert(0) += 1;
        group.baseline_tab_ids.extend(baseline_tab_ids);
        group.baseline_term_ids.extend(baseline_term_ids);
        true
    }

    #[cfg(test)]
    pub fn release_unowned_worktree_reservation(&self, canon_root: &str) {
        let key = norm_worktree_key(canon_root);
        let mut st = self
            .reservation_state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        st.groups.retain(|group_key, group| {
            if group_key == &key {
                if let Some(cnt) = group.owner_slots.get_mut(&None) {
                    *cnt = cnt.saturating_sub(1);
                    if *cnt == 0 {
                        group.owner_slots.remove(&None);
                    }
                }
                let remaining_slots: usize = group.owner_slots.values().sum();
                group.pending_count = group.pending_count.min(remaining_slots);
            }
            group.pending_count > 0
        });
    }

    pub fn is_worktree_reserved(&self, canon_root: &str) -> bool {
        let st = self
            .reservation_state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        st.groups.iter().any(|(group_key, group)| {
            group.pending_count > 0 && paths_overlap_or_same(canon_root, group_key)
        })
    }

    pub fn acknowledge_worktree_reservations_for_live_refs(
        &self,
        live_tabs: &[(String, String)],
        live_terms: &[(String, Option<String>, String)],
    ) {
        if live_tabs.is_empty() && live_terms.is_empty() {
            return;
        }
        let mut paths_by_tab: HashMap<&str, Vec<&str>> = HashMap::new();
        for (tid, path) in live_tabs {
            if !tid.trim().is_empty() && !path.trim().is_empty() {
                paths_by_tab
                    .entry(tid.as_str())
                    .or_default()
                    .push(path.as_str());
            }
        }
        let mut terms_by_tab: HashMap<&str, Vec<&str>> = HashMap::new();
        let mut term_refs: Vec<(&str, Option<&str>, &str)> = Vec::new();
        for (addr, tab_opt, path) in live_terms {
            if addr.trim().is_empty() || path.trim().is_empty() {
                continue;
            }
            if let Some(tid) = tab_opt.as_deref().filter(|t| !t.trim().is_empty()) {
                terms_by_tab.entry(tid).or_default().push(addr.as_str());
            }
            term_refs.push((addr.as_str(), tab_opt.as_deref(), path.as_str()));
        }
        let mut st = self
            .reservation_state
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        for (tid, paths) in paths_by_tab {
            for (group_key, group) in st.groups.iter_mut() {
                if group.pending_count > 0
                    && !group.baseline_tab_ids.contains(tid)
                    && !group.claimed_tab_ids.contains(tid)
                    && paths.iter().any(|p| paths_overlap_or_same(p, group_key))
                {
                    group.pending_count -= 1;
                    group.claimed_tab_ids.insert(tid.to_string());
                    if let Some(addrs) = terms_by_tab.get(tid) {
                        for addr in addrs {
                            group.claimed_term_ids.insert((*addr).to_string());
                        }
                    }
                    break;
                }
            }
        }
        for (addr, tab_opt, path) in term_refs {
            for (group_key, group) in st.groups.iter_mut() {
                if group.pending_count == 0
                    || group.baseline_term_ids.contains(addr)
                    || group.claimed_term_ids.contains(addr)
                    || !paths_overlap_or_same(path, group_key)
                {
                    continue;
                }
                let attached_already_claimed =
                    tab_opt.is_some_and(|tid| group.claimed_tab_ids.contains(tid));
                if attached_already_claimed {
                    group.claimed_term_ids.insert(addr.to_string());
                    continue;
                }
                group.pending_count -= 1;
                group.claimed_term_ids.insert(addr.to_string());
                if let Some(tid) = tab_opt.filter(|t| !t.trim().is_empty()) {
                    if !group.baseline_tab_ids.contains(tid) {
                        group.claimed_tab_ids.insert(tid.to_string());
                    }
                }
                break;
            }
        }
        st.groups.retain(|_, group| group.pending_count > 0);
    }

    pub fn mark_worktree_removing(&self, canon_root: &str) {
        let key = norm_worktree_key(canon_root);
        if key.is_empty() {
            return;
        }
        let mut removing = self
            .removing_worktrees
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        removing.insert(key);
    }

    pub fn unmark_worktree_removing(&self, canon_root: &str) {
        let key = norm_worktree_key(canon_root);
        if key.is_empty() {
            return;
        }
        let mut removing = self
            .removing_worktrees
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        removing.remove(&key);
    }

    pub fn find_removing_worktree_root(&self, canon_path: &str) -> Option<String> {
        let target = norm_worktree_key(canon_path);
        if target.is_empty() {
            return None;
        }
        let removing = self
            .removing_worktrees
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        removing
            .iter()
            .find(|root| target == **root || target.starts_with(&format!("{root}/")))
            .cloned()
    }

    #[cfg(test)]
    fn active_entry_count(&self) -> usize {
        let mut map = self.locks.lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|_, w| w.strong_count() > 0);
        map.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::time::{sleep, Duration};

    #[tokio::test]
    async fn lock_serializes_same_tab_and_allows_parallel_distinct_tabs() {
        let reg = Arc::new(TabLockRegistry::new());
        let g1 = reg.lock("tab-a").await;
        assert_eq!(g1.tab_id(), "tab-a");

        // Same tab try_lock fails while held; different tab succeeds concurrently.
        assert!(reg.try_lock("tab-a").is_none());
        let g2 = reg.try_lock("tab-b").expect("distinct tab should lock");
        assert_eq!(g2.tab_id(), "tab-b");
        assert_eq!(reg.active_entry_count(), 2);

        drop(g2);
        drop(g1);
        assert_eq!(reg.active_entry_count(), 0);
    }

    #[tokio::test]
    async fn waiters_resume_in_exclusive_order_after_drop() {
        let reg = Arc::new(TabLockRegistry::new());
        let in_cs = Arc::new(AtomicUsize::new(0));
        let max_seen = Arc::new(AtomicUsize::new(0));

        let mut handles = Vec::new();
        for _ in 0..5 {
            let r = Arc::clone(&reg);
            let cur = Arc::clone(&in_cs);
            let mx = Arc::clone(&max_seen);
            handles.push(tokio::spawn(async move {
                let _g = r.lock("tab-shared").await;
                let now = cur.fetch_add(1, Ordering::SeqCst) + 1;
                mx.fetch_max(now, Ordering::SeqCst);
                sleep(Duration::from_millis(8)).await;
                cur.fetch_sub(1, Ordering::SeqCst);
            }));
        }
        for h in handles {
            h.await.unwrap();
        }
        assert_eq!(max_seen.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn worktree_reservations_and_removing_roots_handle_ack_owner_drop_and_subpaths() {
        let reg = TabLockRegistry::new();
        reg.register_reservation_owner(101);
        reg.register_reservation_owner(202);
        // Unregistered owner cannot leak a reservation.
        assert!(!reg.reserve_worktree(
            "/tmp/wts/repo/wt-ghost",
            Some(999),
            HashSet::new(),
            HashSet::new()
        ));

        // Client A and B concurrently reserve the SAME worktree wt-1.
        assert!(reg.reserve_worktree(
            "/tmp/wts/repo/wt-1",
            Some(101),
            HashSet::from(["tb-old-1".to_string()]),
            HashSet::from(["tm-old-1".to_string()]),
        ));
        assert!(reg.reserve_worktree(
            "/tmp/wts/repo/wt-1",
            Some(202),
            HashSet::from(["tb-old-1".to_string()]),
            HashSet::from(["tm-old-1".to_string()]),
        ));
        assert!(reg.reserve_worktree(
            "/tmp/wts/repo/wt-3",
            None,
            HashSet::from(["tb-old-3".to_string()]),
            HashSet::from(["tm-old-3".to_string()]),
        ));
        assert!(reg.is_worktree_reserved("/tmp/wts/repo/wt-1"));
        assert!(reg.is_worktree_reserved("/tmp/wts/repo/wt-1/subdir"));
        assert!(!reg.is_worktree_reserved("/tmp/wts/repo/wt-other"));

        // Baseline tab & terminal must NOT consume any slot.
        reg.acknowledge_worktree_reservations_for_live_refs(
            &[("tb-old-1".to_string(), "/tmp/wts/repo/wt-1".to_string())],
            &[(
                "tm-old-1".to_string(),
                Some("tb-old-1".to_string()),
                "/tmp/wts/repo/wt-1".to_string(),
            )],
        );
        assert!(reg.is_worktree_reserved("/tmp/wts/repo/wt-1"));

        // Client A opens tb-a (with multiple panes + attached terminal tm-a): consumes ONLY 1 slot, keeping B's reservation alive.
        reg.acknowledge_worktree_reservations_for_live_refs(
            &[
                ("tb-a".to_string(), "/tmp/wts/repo/wt-1".to_string()),
                ("tb-a".to_string(), "/tmp/wts/repo/wt-1/nested".to_string()),
            ],
            &[(
                "tm-a".to_string(),
                Some("tb-a".to_string()),
                "/tmp/wts/repo/wt-1".to_string(),
            )],
        );
        assert!(reg.is_worktree_reserved("/tmp/wts/repo/wt-1"));

        // Repeated snapshots with tb-a + tm-a and disconnecting A still keep B's slot alive.
        reg.acknowledge_worktree_reservations_for_live_refs(
            &[("tb-a".to_string(), "/tmp/wts/repo/wt-1".to_string())],
            &[(
                "tm-a".to_string(),
                Some("tb-a".to_string()),
                "/tmp/wts/repo/wt-1".to_string(),
            )],
        );
        reg.release_worktree_reservations_for_owner(101);
        assert!(reg.is_worktree_reserved("/tmp/wts/repo/wt-1"));
        assert!(!reg.reserve_worktree(
            "/tmp/wts/repo/wt-1",
            Some(101),
            HashSet::new(),
            HashSet::new()
        ));

        // Client B opening tb-b consumes the second slot and clears wt-1's reservation group.
        reg.acknowledge_worktree_reservations_for_live_refs(
            &[("tb-b".to_string(), "/tmp/wts/repo/wt-1".to_string())],
            &[],
        );
        assert!(!reg.is_worktree_reserved("/tmp/wts/repo/wt-1"));

        // New terminal created inside an already-baselined tab (tb-old-3) acknowledges the reservation.
        assert!(reg.is_worktree_reserved("/tmp/wts/repo/wt-3"));
        reg.acknowledge_worktree_reservations_for_live_refs(
            &[("tb-old-3".to_string(), "/tmp/wts/repo/wt-3".to_string())],
            &[(
                "tm-split-new".to_string(),
                Some("tb-old-3".to_string()),
                "/tmp/wts/repo/wt-3".to_string(),
            )],
        );
        assert!(!reg.is_worktree_reserved("/tmp/wts/repo/wt-3"));

        reg.mark_worktree_removing("/tmp/wts/repo/wt-del/");
        assert_eq!(
            reg.find_removing_worktree_root("/tmp/wts/repo/wt-del")
                .as_deref(),
            Some("/tmp/wts/repo/wt-del")
        );
        assert_eq!(
            reg.find_removing_worktree_root("/tmp/wts/repo/wt-del/nested/dir")
                .as_deref(),
            Some("/tmp/wts/repo/wt-del")
        );
        assert_eq!(reg.find_removing_worktree_root("/tmp/wts/repo/wt-2"), None);
        reg.unmark_worktree_removing("/tmp/wts/repo/wt-del");
        assert_eq!(
            reg.find_removing_worktree_root("/tmp/wts/repo/wt-del"),
            None
        );
    }
}
