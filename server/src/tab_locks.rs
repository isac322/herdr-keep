use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};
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

/// Per-`tab_id` asynchronous mutex registry shared across `Hub`, `scheduler`,
/// and `reconciler` so compound layout/DB/terminal transitions serialize per tab
/// without re-entrant deadlocks or cross-tab blocking. Also tracks owner-scoped
/// non-expiring worktree acquisition reservations and in-flight removal roots.
#[derive(Default)]
pub struct TabLockRegistry {
    locks: StdMutex<HashMap<String, Weak<AsyncMutex<()>>>>,
    next_reservation_id: AtomicU64,
    active_owners: StdMutex<HashSet<u64>>,
    worktree_reservations: StdMutex<HashMap<u64, (String, Option<u64>)>>,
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
        self.active_owners
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(owner_id);
    }

    pub fn release_worktree_reservations_for_owner(&self, owner_id: u64) {
        self.active_owners
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&owner_id);
        let mut reservations = self
            .worktree_reservations
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        reservations.retain(|_, (_, owner)| *owner != Some(owner_id));
    }

    pub fn reserve_worktree(&self, canon_root: &str, owner_id: Option<u64>) -> Option<u64> {
        let key = norm_worktree_key(canon_root);
        if key.is_empty() {
            return None;
        }
        if let Some(id) = owner_id {
            let owners = self.active_owners.lock().unwrap_or_else(|e| e.into_inner());
            if !owners.contains(&id) {
                return None;
            }
        }
        let id = self.next_reservation_id.fetch_add(1, Ordering::Relaxed) + 1;
        let mut reservations = self
            .worktree_reservations
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        reservations.insert(id, (key, owner_id));
        Some(id)
    }

    #[cfg(test)]
    pub fn release_worktree_reservation(&self, reservation_id: u64) {
        self.worktree_reservations
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&reservation_id);
    }

    pub fn is_worktree_reserved(&self, canon_root: &str) -> bool {
        let reservations = self
            .worktree_reservations
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        reservations
            .values()
            .any(|(reserved, _)| paths_overlap_or_same(canon_root, reserved))
    }

    pub fn acknowledge_worktree_reservations_for_paths(&self, live_canon_paths: &[String]) {
        if live_canon_paths.is_empty() {
            return;
        }
        let mut reservations = self
            .worktree_reservations
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        reservations.retain(|_, (reserved, _)| {
            !live_canon_paths
                .iter()
                .any(|live| paths_overlap_or_same(live, reserved))
        });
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
        assert_eq!(
            reg.reserve_worktree("/tmp/wts/repo/wt-ghost", Some(999)),
            None
        );

        let r1 = reg
            .reserve_worktree("/tmp/wts/repo/wt-1", Some(101))
            .expect("registered owner reserves");
        let r2 = reg
            .reserve_worktree("/tmp/wts/repo/wt-2", Some(202))
            .expect("second owner reserves");
        let r_unowned = reg
            .reserve_worktree("/tmp/wts/repo/wt-3", None)
            .expect("unowned reservation");
        assert!(reg.is_worktree_reserved("/tmp/wts/repo/wt-1"));
        assert!(reg.is_worktree_reserved("/tmp/wts/repo/wt-1/subdir"));
        assert!(!reg.is_worktree_reserved("/tmp/wts/repo/wt-other"));

        // Owner disconnect releases only that owner's reservations.
        reg.release_worktree_reservations_for_owner(101);
        assert!(!reg.is_worktree_reserved("/tmp/wts/repo/wt-1"));
        assert!(reg.is_worktree_reserved("/tmp/wts/repo/wt-2"));
        assert_eq!(reg.reserve_worktree("/tmp/wts/repo/wt-1", Some(101)), None);

        // Live path acknowledgement releases matching reservations.
        reg.acknowledge_worktree_reservations_for_paths(&["/tmp/wts/repo/wt-2".to_string()]);
        assert!(!reg.is_worktree_reserved("/tmp/wts/repo/wt-2"));
        assert!(reg.is_worktree_reserved("/tmp/wts/repo/wt-3"));
        reg.release_worktree_reservation(r_unowned);
        assert!(!reg.is_worktree_reserved("/tmp/wts/repo/wt-3"));
        let _ = (r1, r2);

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
