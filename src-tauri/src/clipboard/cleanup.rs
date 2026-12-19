use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

const MAX_PENDING_CLEANUPS: usize = 1024;

#[derive(Default)]
struct CleanupQueue {
    pending: Mutex<HashMap<PathBuf, Instant>>,
    ready: Condvar,
}

impl CleanupQueue {
    fn schedule(&self, target: PathBuf, delay: Duration) {
        let mut pending = self
            .pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if pending.len() >= MAX_PENDING_CLEANUPS && !pending.contains_key(&target) {
            return;
        }
        pending.insert(target, Instant::now() + delay);
        self.ready.notify_one();
    }

    fn next_expired(&self) -> Vec<PathBuf> {
        let mut pending = self
            .pending
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        loop {
            let now = Instant::now();
            let Some(earliest) = pending.values().copied().min() else {
                pending = self
                    .ready
                    .wait(pending)
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                continue;
            };
            if earliest > now {
                let (next, _) = self
                    .ready
                    .wait_timeout(pending, earliest - now)
                    .unwrap_or_else(|poisoned| poisoned.into_inner());
                pending = next;
                continue;
            }
            let due: Vec<PathBuf> = pending
                .iter()
                .filter(|(_, deadline)| **deadline <= now)
                .map(|(path, _)| path.clone())
                .collect();
            for path in &due {
                pending.remove(path);
            }
            return due;
        }
    }
}

static CLEANUP_QUEUE: OnceLock<Option<Arc<CleanupQueue>>> = OnceLock::new();

// Single detached worker thread (equivalent to Node `setTimeout(...).unref()`): bounded memory,
// deduplicated by path, never blocks process exit, and never spawns per-call OS threads.
pub fn schedule_delayed_delete(target: PathBuf, delay: Duration) {
    let queue = CLEANUP_QUEUE.get_or_init(|| {
        let queue = Arc::new(CleanupQueue::default());
        let worker_queue = Arc::clone(&queue);
        std::thread::Builder::new()
            .name("clipboard-cleanup".into())
            .spawn(move || loop {
                for path in worker_queue.next_expired() {
                    let _ = std::fs::remove_file(path);
                }
            })
            .ok()
            .map(|_| queue)
    });
    if let Some(queue) = queue {
        queue.schedule(target, delay);
    }
}
