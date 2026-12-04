use std::collections::HashMap;
use std::sync::{Arc, Mutex as StdMutex, Weak};
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};

/// Per-`tab_id` asynchronous mutex registry shared across `Hub`, `scheduler`,
/// and `reconciler` so compound layout/DB/terminal transitions serialize per tab
/// without re-entrant deadlocks or cross-tab blocking.
#[derive(Default)]
pub struct TabLockRegistry {
    locks: StdMutex<HashMap<String, Weak<AsyncMutex<()>>>>,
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
}
