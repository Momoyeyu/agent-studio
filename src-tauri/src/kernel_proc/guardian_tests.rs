#![cfg(unix)]

use super::guardian::{supervise_with, BootFailure, SupervisorDeps};
use super::*;
use crate::legacy_cleanup::LegacyCleanupTimeouts;
use crate::node_runtime::find_node24;
use std::cell::RefCell;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering as AtomicOrdering};

static NEXT_DIR: AtomicU32 = AtomicU32::new(0);

struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Self {
        let id = NEXT_DIR.fetch_add(1, AtomicOrdering::Relaxed);
        let path = std::env::temp_dir().join(format!("as-guardian-{}-{id}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).expect("mkdir");
        Self(path)
    }

    fn script(&self, name: &str, body: &str) -> PathBuf {
        let path = self.0.join(name);
        fs::write(&path, body).expect("write script");
        path
    }

    fn config(&self, entry: PathBuf) -> KernelBootConfig {
        KernelBootConfig {
            db_path: self.0.join("studio.db"),
            studio_home: Some(self.0.clone()),
            kernel_entry: Ok(entry),
            resource_dir: None,
            app_version: "0.8.0".into(),
            channel: "stable",
            base_env: vec![("PATH".into(), "/usr/bin:/bin".into())],
            ready_timeout: Duration::from_secs(3),
            lock_deadline: Duration::from_secs(1),
            legacy_timeouts: LegacyCleanupTimeouts {
                rpc: Duration::from_millis(100),
                exit_poll: Duration::from_millis(100),
                poll_interval: Duration::from_millis(20),
                cmdline_probe: Duration::from_millis(200),
                post_signal: Duration::from_millis(100),
            },
        }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

// Records events and asserts the manager is never locked while the sink runs.
fn recording_sink(manager: &Arc<KernelManager>) -> (EventSink, Arc<Mutex<Vec<String>>>) {
    let log = Arc::new(Mutex::new(Vec::new()));
    let sink_log = Arc::clone(&log);
    let weak = Arc::downgrade(manager);
    let sink: EventSink = Arc::new(move |event| {
        let manager = weak.upgrade().expect("manager alive");
        let entry = match event {
            KernelEvent::Restarted => {
                let info = manager
                    .cached_result()
                    .expect("new KernelInfo published before host://kernel-restarted")
                    .expect("ready");
                format!("restarted:{}", info.url)
            }
            KernelEvent::Error(error) => {
                assert_eq!(
                    manager.cached_result(),
                    Some(Err(error.clone())),
                    "terminal error published before host://kernel-error"
                );
                format!("error:{}:{}", error.code.as_str(), error.message)
            }
        };
        sink_log.lock().expect("log").push(entry);
    });
    (sink, log)
}

fn boot_with_script(
    manager: &KernelManager,
    config: &KernelBootConfig,
    node: &str,
    entry: &std::path::Path,
) -> Result<(KernelInfo, Arc<child::ChildSlot>), BootFailure> {
    let token = generate_master_token().expect("token");
    manager
        .spawn_kernel(config, entry, node, &token)
        .map_err(|error| match (manager.is_stopping(), error.fail_closed) {
            (true, _) => BootFailure::Stopping(error.error),
            (false, true) => BootFailure::FailClosed(error.error),
            (false, false) => BootFailure::Crash(error.error),
        })
}

fn wait_until(timeout: Duration, mut condition: impl FnMut() -> bool) {
    let deadline = Instant::now() + timeout;
    while !condition() {
        assert!(
            Instant::now() < deadline,
            "condition not met in {timeout:?}"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn restarts_with_1s_2s_4s_backoff_then_trips_breaker_and_emits_events() {
    let dir = TempDir::new();
    let node = find_node24(None).expect("node 24");
    let counter = dir.0.join("boots");
    // Every generation prints ready with a unique URL, then exits with code 7 after 30ms.
    let entry = dir.script(
        "crash-after-ready.cjs",
        &format!(
            r#"
const fs = require('node:fs');
const n = Number(fs.existsSync({counter:?}) ? fs.readFileSync({counter:?}, 'utf8') : '0') + 1;
fs.writeFileSync({counter:?}, String(n));
console.log(JSON.stringify({{ type: 'studio-kernel-ready', url: `http://127.0.0.1:${{1000 + n}}` }}));
setTimeout(() => process.exit(7), 30);
"#,
            counter = counter.to_string_lossy()
        ),
    );
    let config = dir.config(entry.clone());
    let manager = Arc::new(KernelManager::new());
    let (sink, events) = recording_sink(&manager);
    manager.set_event_sink(sink);

    let (first_info, first_slot) =
        boot_with_script(&manager, &config, &node, &entry).expect("first boot");
    manager.publish_ready(first_info);

    let fake_now = RefCell::new(Instant::now());
    let sleeps = RefCell::new(Vec::new());
    let boot_calls = AtomicU32::new(0);
    let deps = SupervisorDeps {
        boot: &|| {
            boot_calls.fetch_add(1, AtomicOrdering::SeqCst);
            boot_with_script(&manager, &config, &node, &entry)
        },
        sleep: &|duration| {
            sleeps.borrow_mut().push(duration);
            *fake_now.borrow_mut() += duration;
            !manager.is_stopping()
        },
        now: &|| *fake_now.borrow(),
    };
    supervise_with(&manager, &config, first_slot, &deps);

    assert_eq!(
        *sleeps.borrow(),
        vec![
            Duration::from_secs(1),
            Duration::from_secs(2),
            Duration::from_secs(4)
        ]
    );
    assert_eq!(boot_calls.load(AtomicOrdering::SeqCst), 3);
    assert_eq!(manager.kernel_pid(), None);
    let final_error = manager.cached_result().expect("terminal").unwrap_err();
    assert_eq!(final_error.code, KernelErrorCode::KernelCrashLoop);
    assert!(final_error.message.contains("backups"), "{final_error:?}");
    assert!(final_error.message.contains("0.7.12"), "{final_error:?}");
    let events = events.lock().expect("events").clone();
    assert_eq!(
        events[..3],
        [
            "restarted:http://127.0.0.1:1002",
            "restarted:http://127.0.0.1:1003",
            "restarted:http://127.0.0.1:1004",
        ]
    );
    assert_eq!(events.len(), 4);
    assert!(
        events[3].starts_with("error:kernel_crash_loop:"),
        "{events:?}"
    );
}

#[test]
fn fail_closed_restart_error_stops_without_further_restart_and_emits_kernel_error() {
    for (code, expected) in [
        ("backup_failed", KernelErrorCode::BackupFailed),
        ("db_corrupt", KernelErrorCode::DbCorrupt),
    ] {
        let dir = TempDir::new();
        let node = find_node24(None).expect("node 24");
        let crash = dir.script(
            "crash.cjs",
            "console.log(JSON.stringify({ type: 'studio-kernel-ready', url: 'http://127.0.0.1:1' })); setTimeout(() => process.exit(1), 20);",
        );
        let refuse = dir.script(
            "refuse.cjs",
            &format!(
                "console.log(JSON.stringify({{ type: 'studio-kernel-error', code: '{code}', message: 'fail closed' }})); process.exit(1);"
            ),
        );
        let config = dir.config(crash.clone());
        let manager = Arc::new(KernelManager::new());
        let (sink, events) = recording_sink(&manager);
        manager.set_event_sink(sink);

        let (info, slot) = boot_with_script(&manager, &config, &node, &crash).expect("first boot");
        manager.publish_ready(info);
        let attempts = AtomicU32::new(0);
        let deps = SupervisorDeps {
            boot: &|| {
                attempts.fetch_add(1, AtomicOrdering::SeqCst);
                boot_with_script(&manager, &config, &node, &refuse)
            },
            sleep: &|_| !manager.is_stopping(),
            now: &Instant::now,
        };
        supervise_with(&manager, &config, slot, &deps);

        assert_eq!(attempts.load(AtomicOrdering::SeqCst), 1, "{code}");
        assert_eq!(
            manager.cached_result(),
            Some(Err(KernelError::new(expected, "fail closed"))),
            "{code}"
        );
        assert_eq!(
            *events.lock().expect("events"),
            vec![format!("error:{}:fail closed", expected.as_str())]
        );
    }
}

#[test]
fn locked_restart_error_never_restarts() {
    let dir = TempDir::new();
    let node = find_node24(None).expect("node 24");
    let crash = dir.script(
        "crash.cjs",
        "console.log(JSON.stringify({ type: 'studio-kernel-ready', url: 'http://127.0.0.1:1' })); setTimeout(() => process.exit(0), 20);",
    );
    let locked = dir.script(
        "locked.cjs",
        "console.log(JSON.stringify({ type: 'studio-kernel-locked' })); process.exit(0);",
    );
    let config = dir.config(crash.clone());
    let manager = Arc::new(KernelManager::new());
    let (sink, events) = recording_sink(&manager);
    manager.set_event_sink(sink);
    let (info, slot) = boot_with_script(&manager, &config, &node, &crash).expect("first boot");
    manager.publish_ready(info);

    let attempts = AtomicU32::new(0);
    let deps = SupervisorDeps {
        boot: &|| {
            attempts.fetch_add(1, AtomicOrdering::SeqCst);
            boot_with_script(&manager, &config, &node, &locked)
        },
        sleep: &|_| !manager.is_stopping(),
        now: &Instant::now,
    };
    supervise_with(&manager, &config, slot, &deps);

    assert_eq!(attempts.load(AtomicOrdering::SeqCst), 1);

    assert_eq!(
        manager.cached_result(),
        Some(Err(KernelError::new(
            KernelErrorCode::KernelLocked,
            "studio-kernel-locked"
        )))
    );
    assert_eq!(
        *events.lock().expect("events"),
        vec!["error:kernel_locked:studio-kernel-locked".to_string()]
    );
}

#[test]
fn dead_kernel_is_pending_immediately_and_stop_during_backoff_never_restarts() {
    let dir = TempDir::new();
    let node = find_node24(None).expect("node 24");
    let entry = dir.script(
        "stay-ready.cjs",
        r#"
console.log(JSON.stringify({ type: 'studio-kernel-ready', url: 'http://127.0.0.1:1' }));
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
"#,
    );
    let config = dir.config(entry.clone());
    let manager = Arc::new(KernelManager::new());
    let (sink, events) = recording_sink(&manager);
    manager.set_event_sink(sink);
    let (info, slot) = boot_with_script(&manager, &config, &node, &entry).expect("first boot");
    manager.publish_ready(info);
    assert!(manager.cached_result().expect("ready").is_ok());

    // Exact-PID kill of the owned child; as soon as the exit is recorded, the stale `Ok` is hidden.
    slot.force_kill(Instant::now() + Duration::from_secs(1));
    wait_until(Duration::from_secs(2), || slot.has_exited());
    assert_eq!(manager.cached_result(), None);
    assert_eq!(manager.ready_info(), None);

    let manager_thread = Arc::clone(&manager);
    let config_thread = config.clone();
    let handle = std::thread::spawn(move || {
        let deps = SupervisorDeps {
            boot: &|| panic!("must not restart after stop()"),
            sleep: &|duration| manager_thread.sleep_unless_stopping(duration),
            now: &Instant::now,
        };
        supervise_with(&manager_thread, &config_thread, slot, &deps);
    });
    std::thread::sleep(Duration::from_millis(50));
    let started = Instant::now();
    manager.stop(Instant::now() + Duration::from_secs(2));
    handle.join().expect("supervisor exits on stop");
    assert!(
        started.elapsed() < Duration::from_millis(500),
        "stop() did not wake backoff promptly: {:?}",
        started.elapsed()
    );
    assert!(events.lock().expect("events").is_empty());
}

#[test]
fn consecutive_transient_restart_failures_exhaust_window_then_trip_breaker() {
    let dir = TempDir::new();
    let node = find_node24(None).expect("node 24");
    let crash = dir.script(
        "crash.cjs",
        "console.log(JSON.stringify({ type: 'studio-kernel-ready', url: 'http://127.0.0.1:1' })); setTimeout(() => process.exit(9), 20);",
    );
    let silent = dir.script("silent.cjs", "setInterval(() => {}, 1000);");
    let config = dir.config(crash.clone());
    let manager = Arc::new(KernelManager::new());
    let (sink, events) = recording_sink(&manager);
    manager.set_event_sink(sink);
    let (info, slot) = boot_with_script(&manager, &config, &node, &crash).expect("first boot");
    manager.publish_ready(info);
    // Keep the first real-Node boot on the generous default; only silent restarts time out fast.
    let mut config = config;
    config.ready_timeout = Duration::from_millis(200);

    let fake_now = RefCell::new(Instant::now());
    let sleeps = RefCell::new(Vec::new());
    let attempts = AtomicU32::new(0);
    let deps = SupervisorDeps {
        boot: &|| {
            attempts.fetch_add(1, AtomicOrdering::SeqCst);
            boot_with_script(&manager, &config, &node, &silent)
        },
        sleep: &|duration| {
            sleeps.borrow_mut().push(duration);
            *fake_now.borrow_mut() += duration;
            !manager.is_stopping()
        },
        now: &|| *fake_now.borrow(),
    };
    supervise_with(&manager, &config, slot, &deps);

    assert_eq!(attempts.load(AtomicOrdering::SeqCst), 3);
    assert_eq!(
        *sleeps.borrow(),
        vec![
            Duration::from_secs(1),
            Duration::from_secs(2),
            Duration::from_secs(4)
        ]
    );
    let error = manager.cached_result().expect("terminal").unwrap_err();
    assert_eq!(error.code, KernelErrorCode::KernelCrashLoop);
    assert_eq!(manager.kernel_pid(), None);
    let events = events.lock().expect("events").clone();
    assert_eq!(events.len(), 1, "{events:?}");
    assert!(events[0].starts_with("error:kernel_crash_loop:"));
}
