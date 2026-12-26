use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

use super::{is_managed_png_name, CLIPBOARD_MAX_AGE, CLIPBOARD_MAX_FILES};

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

// Best-effort age + count cap run on each new clipboard write (no background timer). Only regular
// files matching Studio's managed clipboard PNG name are eligible: non-image files, subdirectories,
// and symlinks are never deleted or followed, and a symlinked clipboard dir is refused outright.
pub fn prune_clipboard_dir(clipboard_dir: &Path, now: SystemTime) {
    let Ok(dir_meta) = std::fs::symlink_metadata(clipboard_dir) else {
        return;
    };
    if !dir_meta.file_type().is_dir() || dir_meta.file_type().is_symlink() {
        return;
    }
    let Ok(entries) = std::fs::read_dir(clipboard_dir) else {
        return;
    };
    let mut images: Vec<(PathBuf, SystemTime)> = Vec::new();
    for entry in entries.flatten() {
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        if !is_managed_png_name(name) {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = std::fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.file_type().is_file() || meta.file_type().is_symlink() {
            continue;
        }
        let Ok(modified) = meta.modified() else {
            continue;
        };
        if now
            .duration_since(modified)
            .is_ok_and(|age| age > CLIPBOARD_MAX_AGE)
        {
            let _ = std::fs::remove_file(&path);
            continue;
        }
        images.push((path, modified));
    }
    if images.len() <= CLIPBOARD_MAX_FILES {
        return;
    }
    images.sort_by(|(left_path, left_time), (right_path, right_time)| {
        left_time
            .cmp(right_time)
            .then_with(|| left_path.cmp(right_path))
    });
    let excess = images.len() - CLIPBOARD_MAX_FILES;
    for (path, _) in images.into_iter().take(excess) {
        let _ = std::fs::remove_file(path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::sync::atomic::{AtomicU32, Ordering};

    static NEXT_DIR: AtomicU32 = AtomicU32::new(0);

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let id = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
            let path =
                std::env::temp_dir().join(format!("as-clip-prune-{}-{id}", std::process::id()));
            std::fs::create_dir_all(&path).expect("mkdir");
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn write_aged(dir: &Path, name: &str, modified: SystemTime) -> PathBuf {
        let path = dir.join(name);
        let mut file = std::fs::File::create(&path).expect("create");
        file.write_all(&[0x89, 0x50, 0x4e, 0x47]).expect("write");
        file.set_modified(modified).expect("set_modified");
        path
    }

    fn managed_names(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .expect("read_dir")
            .flatten()
            .filter_map(|entry| entry.file_name().to_str().map(str::to_owned))
            .filter(|name| is_managed_png_name(name))
            .collect();
        names.sort();
        names
    }

    fn managed_name(index: usize) -> String {
        format!("20261214-120000-{index:08x}.png")
    }

    #[test]
    fn age_cap_deletes_only_images_older_than_seven_days() {
        let dir = TempDir::new();
        let now = SystemTime::UNIX_EPOCH + Duration::from_secs(1_800_000_000);
        let expired = write_aged(
            &dir.0,
            &managed_name(1),
            now - CLIPBOARD_MAX_AGE - Duration::from_secs(1),
        );
        let boundary = write_aged(&dir.0, &managed_name(2), now - CLIPBOARD_MAX_AGE);
        let recent = write_aged(&dir.0, &managed_name(3), now - Duration::from_secs(60));
        let future = write_aged(&dir.0, &managed_name(4), now + Duration::from_secs(3600));

        prune_clipboard_dir(&dir.0, now);

        assert!(!expired.exists(), "older than 7 days is deleted");
        assert!(boundary.exists(), "exactly 7 days old is kept");
        assert!(recent.exists(), "recent image is kept");
        assert!(future.exists(), "future mtime is kept");
    }

    #[test]
    fn count_cap_keeps_the_200_newest_recent_images() {
        let dir = TempDir::new();
        let base = SystemTime::UNIX_EPOCH + Duration::from_secs(1_800_000_000);
        let total = CLIPBOARD_MAX_FILES + 5;
        for index in 0..total {
            write_aged(
                &dir.0,
                &managed_name(index),
                base + Duration::from_secs(index as u64),
            );
        }

        prune_clipboard_dir(&dir.0, base + Duration::from_secs(total as u64));

        let remaining = managed_names(&dir.0);
        assert_eq!(remaining.len(), CLIPBOARD_MAX_FILES);
        for index in 0..5 {
            assert!(
                !dir.0.join(managed_name(index)).exists(),
                "oldest image {index} must be evicted"
            );
        }
        for index in 5..total {
            assert!(
                dir.0.join(managed_name(index)).exists(),
                "newer image {index} must be kept"
            );
        }
    }

    #[test]
    fn non_image_files_and_subdirectories_are_never_deleted() {
        let dir = TempDir::new();
        let now = SystemTime::UNIX_EPOCH + Duration::from_secs(1_800_000_000);
        let old = now - CLIPBOARD_MAX_AGE - Duration::from_secs(86_400);
        let notes = write_aged(&dir.0, "notes.txt", old);
        let loose_png = write_aged(&dir.0, "screenshot.png", old);
        let nested_dir = dir.0.join("nested");
        std::fs::create_dir_all(&nested_dir).expect("nested");
        let nested_png = write_aged(&nested_dir, &managed_name(9), old);
        let expired = write_aged(&dir.0, &managed_name(1), old);

        prune_clipboard_dir(&dir.0, now);

        assert!(!expired.exists());
        assert!(notes.exists(), "non-image file untouched");
        assert!(loose_png.exists(), "unmanaged png name untouched");
        assert!(nested_png.exists(), "subdirectories are not descended into");
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_are_never_followed_or_deleted() {
        let dir = TempDir::new();
        let now = SystemTime::UNIX_EPOCH + Duration::from_secs(1_800_000_000);
        let old = now - CLIPBOARD_MAX_AGE - Duration::from_secs(86_400);

        let outside = TempDir::new();
        let outside_image = write_aged(&outside.0, &managed_name(7), old);
        let link = dir.0.join(managed_name(1));
        std::os::unix::fs::symlink(&outside_image, &link).expect("file symlink");

        let outside_dir = TempDir::new();
        let outside_dir_image = write_aged(&outside_dir.0, &managed_name(8), old);
        let dir_link = dir.0.join("linked-dir");
        std::os::unix::fs::symlink(&outside_dir.0, &dir_link).expect("dir symlink");

        prune_clipboard_dir(&dir.0, now);

        assert!(
            std::fs::symlink_metadata(&link).is_ok(),
            "symlink entry itself is left alone"
        );
        assert!(
            outside_image.exists(),
            "symlink target outside dir untouched"
        );
        assert!(
            outside_dir_image.exists(),
            "symlinked subdirectory is never followed"
        );

        let clipboard_link = dir.0.join("clipboard-link");
        std::os::unix::fs::symlink(&outside_dir.0, &clipboard_link).expect("clipboard symlink");
        prune_clipboard_dir(&clipboard_link, now);
        assert!(
            outside_dir_image.exists(),
            "a symlinked clipboard dir is refused outright"
        );
    }

    #[test]
    fn persist_clipboard_image_sweeps_expired_images_on_write() {
        let dir = TempDir::new();
        let storage = dir.0.join("home/tasks/t-1");
        let clipboard = storage.join("clipboard");
        std::fs::create_dir_all(&clipboard).expect("clipboard");
        let stale = write_aged(
            &clipboard,
            &managed_name(1),
            SystemTime::now() - CLIPBOARD_MAX_AGE - Duration::from_secs(3600),
        );

        let result = crate::clipboard::persist_clipboard_image(
            &[0x89, 0x50, 0x4e, 0x47],
            Some("t-1"),
            &|_| Some(storage.clone()),
            &dir.0.join("home"),
            &dir.0.join("temp"),
            None,
        )
        .expect("persist");

        assert!(result.has_image);
        assert!(!stale.exists(), "write triggers the age sweep");
        let saved = PathBuf::from(result.file_path.expect("file path"));
        assert!(saved.exists(), "newly written image survives the sweep");
    }
}
