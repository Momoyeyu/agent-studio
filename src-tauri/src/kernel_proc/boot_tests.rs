use super::*;
use crate::legacy_cleanup::LegacyCleanupTimeouts;
use crate::process_util::pid_is_alive;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering as AtomicOrdering};

static NEXT_DIR: AtomicU32 = AtomicU32::new(0);

struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Self {
        let id = NEXT_DIR.fetch_add(1, AtomicOrdering::Relaxed);
        let path = std::env::temp_dir().join(format!("as-kernel-proc-{}-{id}", std::process::id()));
        fs::create_dir_all(&path).expect("mkdir");
        Self(path)
    }

    fn script(&self, name: &str, body: &str) -> PathBuf {
        let path = self.0.join(name);
        let source =
            format!("const __file = __filename;\nconst __fs = require('node:fs');\n{body}\n");
        fs::write(&path, source).expect("write");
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
            lock_deadline: Duration::from_secs(3),
            legacy_timeouts: LegacyCleanupTimeouts {
                rpc: Duration::from_millis(200),
                exit_poll: Duration::from_millis(200),
                poll_interval: Duration::from_millis(20),
                cmdline_probe: Duration::from_millis(500),
                post_signal: Duration::from_millis(200),
            },
        }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn read_pid(path: &Path) -> u32 {
    fs::read_to_string(format!("{}.pid", path.display()))
        .expect("pid file")
        .trim()
        .parse()
        .expect("pid")
}

#[test]
fn boots_from_fragmented_ready_line_and_stops_on_stdin_eof() {
    let dir = TempDir::new();
    let entry = dir.script(
        "ready-kernel.cjs",
        r#"
console.log('diagnostic line');
process.stdout.write('{"type":"studio-kernel-');
setTimeout(() => {
  __fs.writeFileSync(`${__file}.pid`, String(process.pid));
  process.stdout.write(`ready","url":"http://127.0.0.1:1","token":"${process.env.AGENT_STUDIO_MASTER_TOKEN}"}\r\n`);
  const shutdown = () => {
__fs.writeFileSync(`${__file}.stopped`, 'graceful\n');
process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.stdin.resume();
  process.stdin.on('end', shutdown);
}, 50);
"#,
    );
    let manager = KernelManager::new();
    let info = manager
        .boot_blocking(&dir.config(entry.clone()))
        .expect("boot");
    assert_eq!(info.url, "http://127.0.0.1:1");
    assert_eq!(info.token.len(), 64);
    let pid = manager.kernel_pid().expect("pid");
    assert_eq!(pid, read_pid(&entry));
    assert!(pid_is_alive(pid));

    let started = Instant::now();
    manager.stop(Instant::now() + Duration::from_secs(5));
    assert!(started.elapsed() < Duration::from_secs(3));
    assert!(!pid_is_alive(pid));
    assert_eq!(
        fs::read_to_string(format!("{}.stopped", entry.display())).expect("stopped marker"),
        "graceful\n"
    );
}

#[test]
fn lock_retry_deadline_exceeds_quit_budget() {
    assert!(
        LOCK_RETRY_DEADLINE > crate::quit::QUIT_BUDGET,
        "LOCK_RETRY_DEADLINE ({LOCK_RETRY_DEADLINE:?}) must exceed QUIT_BUDGET ({:?}) so a slow \
         but healthy quit cannot make the next launch fail with kernel_locked",
        crate::quit::QUIT_BUDGET
    );
}

#[test]
fn lock_retry_loop_keeps_retrying_past_three_attempts_until_deadline() {
    let dir = TempDir::new();
    let counter = dir.0.join("attempts");
    let entry = dir.script(
        "flaky-kernel.cjs",
        &format!(
            r#"
const counter = {counter:?};
const n = Number(__fs.existsSync(counter) ? __fs.readFileSync(counter, 'utf8').trim() : '0') + 1;
__fs.writeFileSync(counter, String(n));
if (n < 6) {{
  console.log(JSON.stringify({{ type: 'studio-kernel-locked' }}));
  process.exit(0);
}}
console.log(JSON.stringify({{ type: 'studio-kernel-ready', url: 'http://127.0.0.1:2' }}));
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
"#,
            counter = counter.to_string_lossy()
        ),
    );
    let manager = KernelManager::new();
    let mut config = dir.config(entry);
    config.lock_deadline = Duration::from_secs(5);
    let info = manager
        .boot_blocking(&config)
        .expect("sixth attempt succeeds well past the old 3-attempt cap");
    assert_eq!(info.url, "http://127.0.0.1:2");
    assert_eq!(fs::read_to_string(&counter).expect("counter").trim(), "6");
    manager.stop(Instant::now() + Duration::from_secs(2));

    let locked_counter = dir.0.join("locked-attempts");
    let always_locked = dir.script(
        "locked-kernel.cjs",
        &format!(
            r#"
const counter = {counter:?};
const n = Number(__fs.existsSync(counter) ? __fs.readFileSync(counter, 'utf8').trim() : '0') + 1;
__fs.writeFileSync(counter, String(n));
console.log(JSON.stringify({{ type: 'studio-kernel-locked' }}));
process.exit(0);
"#,
            counter = locked_counter.to_string_lossy()
        ),
    );
    let mut config = dir.config(always_locked);
    config.lock_deadline = Duration::from_millis(1_200);
    let started = Instant::now();
    let error = KernelManager::new().boot_blocking(&config).unwrap_err();
    let elapsed = started.elapsed();
    assert_eq!(error.code, KernelErrorCode::KernelLocked);
    let attempts: u32 = fs::read_to_string(&locked_counter)
        .expect("locked counter")
        .trim()
        .parse()
        .expect("attempt count");
    assert!(
        attempts > 3,
        "must keep retrying past 3 attempts, got {attempts}"
    );
    assert!(
        elapsed >= Duration::from_millis(1_000),
        "gave up before lock_deadline: {elapsed:?}"
    );
    assert!(
        elapsed < Duration::from_secs(4),
        "overshot lock_deadline: {elapsed:?}"
    );
}

#[test]
fn retry_boot_after_terminal_error_reboots_and_publishes_ready() {
    let dir = TempDir::new();
    let locked = dir.script(
        "locked-once.cjs",
        "console.log(JSON.stringify({ type: 'studio-kernel-locked' })); process.exit(0);",
    );
    let mut locked_config = dir.config(locked);
    locked_config.lock_deadline = Duration::from_millis(150);
    let manager = Arc::new(KernelManager::new());
    let first = manager.kernel_info();
    assert!(first.is_err(), "boot has not started yet");
    manager.start_boot(locked_config);
    let error = manager.kernel_info().unwrap_err();
    assert_eq!(error.code, KernelErrorCode::KernelLocked);
    assert_eq!(manager.cached_result(), Some(Err(error)));

    let ready = dir.script(
        "ready-after-retry.cjs",
        r#"
__fs.writeFileSync(`${__file}.pid`, String(process.pid));
console.log(JSON.stringify({ type: 'studio-kernel-ready', url: 'http://127.0.0.1:7' }));
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
"#,
    );
    let info = manager
        .retry_boot(dir.config(ready.clone()))
        .expect("retry boots after terminal error");
    assert_eq!(info.url, "http://127.0.0.1:7");
    assert_eq!(manager.ready_info(), Some(info));
    assert_eq!(manager.kernel_pid(), Some(read_pid(&ready)));
    manager.stop(Instant::now() + Duration::from_secs(2));
}

#[test]
fn retry_boot_is_refused_while_stopping() {
    let dir = TempDir::new();
    let spawns = dir.0.join("spawns");
    let entry = dir.script(
        "fail.cjs",
        &format!(
            "__fs.writeFileSync({spawns:?}, String(Number(__fs.existsSync({spawns:?}) ? __fs.readFileSync({spawns:?}, 'utf8') : '0') + 1)); process.exit(3);",
            spawns = spawns.to_string_lossy()
        ),
    );
    let manager = Arc::new(KernelManager::new());
    assert!(manager.boot_blocking(&dir.config(entry.clone())).is_err());
    manager.stop(Instant::now() + Duration::from_secs(2));

    let error = manager.retry_boot(dir.config(entry)).unwrap_err();
    assert_eq!(error.message, "Shell is quitting");
    assert_eq!(fs::read_to_string(&spawns).expect("spawns"), "1");
}

#[test]
fn retry_boot_is_noop_when_kernel_is_already_live() {
    let dir = TempDir::new();
    let spawns = dir.0.join("spawns");
    let entry = dir.script(
        "ready-live.cjs",
        &format!(
            r#"
__fs.writeFileSync({spawns:?}, String(Number(__fs.existsSync({spawns:?}) ? __fs.readFileSync({spawns:?}, 'utf8') : '0') + 1));
console.log(JSON.stringify({{ type: 'studio-kernel-ready', url: 'http://127.0.0.1:8' }}));
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
"#,
            spawns = spawns.to_string_lossy()
        ),
    );
    let manager = Arc::new(KernelManager::new());
    let first = manager
        .boot_blocking(&dir.config(entry.clone()))
        .expect("boot");
    let pid = manager.kernel_pid().expect("pid");

    let again = manager
        .retry_boot(dir.config(entry))
        .expect("live kernel returns cached info");
    assert_eq!(again, first);
    assert_eq!(manager.kernel_pid(), Some(pid));
    assert_eq!(fs::read_to_string(&spawns).expect("spawns"), "1");
    manager.stop(Instant::now() + Duration::from_secs(2));
}

#[test]
fn retry_boot_joins_in_flight_boot_without_spawning_a_second() {
    let dir = TempDir::new();
    let spawns = dir.0.join("spawns");
    let entry = dir.script(
        "slow-ready.cjs",
        &format!(
            r#"
__fs.writeFileSync({spawns:?}, String(Number(__fs.existsSync({spawns:?}) ? __fs.readFileSync({spawns:?}, 'utf8') : '0') + 1));
setTimeout(() => {{
  console.log(JSON.stringify({{ type: 'studio-kernel-ready', url: 'http://127.0.0.1:9' }}));
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
}}, 300);
"#,
            spawns = spawns.to_string_lossy()
        ),
    );
    let manager = Arc::new(KernelManager::new());
    manager.start_boot(dir.config(entry.clone()));
    let wait_spawn = Instant::now() + Duration::from_secs(3);
    while manager.kernel_pid().is_none() {
        assert!(Instant::now() < wait_spawn, "kernel never spawned");
        std::thread::sleep(Duration::from_millis(10));
    }

    let info = manager
        .retry_boot(dir.config(entry))
        .expect("joins the in-flight boot");
    assert_eq!(info.url, "http://127.0.0.1:9");
    assert_eq!(fs::read_to_string(&spawns).expect("spawns"), "1");
    manager.stop(Instant::now() + Duration::from_secs(2));
}

#[test]
fn reports_ready_timeout_and_reaps_silent_child() {
    let dir = TempDir::new();
    let entry = dir.script(
        "silent-kernel.cjs",
        "__fs.writeFileSync(`${__file}.pid`, String(process.pid)); setInterval(() => {}, 1000);",
    );
    let mut config = dir.config(entry.clone());
    config.ready_timeout = Duration::from_millis(500);
    let started = Instant::now();
    let error = KernelManager::new().boot_blocking(&config).unwrap_err();
    assert_eq!(error.code, KernelErrorCode::ReadyTimeout);
    assert_eq!(error.message, "Timed out waiting for local kernel to start");
    assert!(started.elapsed() < Duration::from_secs(3));
    assert!(!pid_is_alive(read_pid(&entry)));
}

#[test]
fn reports_early_exit_code_during_startup() {
    let dir = TempDir::new();
    let entry = dir.script("crash-kernel.cjs", "process.exit(3);");
    let error = KernelManager::new()
        .boot_blocking(&dir.config(entry))
        .unwrap_err();
    assert_eq!(error.code, KernelErrorCode::SpawnFailed);
    assert_eq!(error.message, "Local kernel exited during startup (code 3)");
}

#[test]
fn stop_escalates_to_exact_pid_sigkill_within_budget() {
    let dir = TempDir::new();
    let entry = dir.script(
        "stubborn-kernel.cjs",
        r#"
process.on('SIGTERM', () => {});
__fs.writeFileSync(`${__file}.pid`, String(process.pid));
console.log(JSON.stringify({ type: 'studio-kernel-ready', url: 'http://127.0.0.1:1' }));
setInterval(() => {}, 1000);
"#,
    );
    let manager = KernelManager::new();
    manager
        .boot_blocking(&dir.config(entry.clone()))
        .expect("boot");
    let pid = manager.kernel_pid().expect("pid");
    let started = Instant::now();
    manager.stop(Instant::now() + Duration::from_millis(900));
    assert!(
        started.elapsed() < Duration::from_millis(1_400),
        "stop overshot deadline: {:?}",
        started.elapsed()
    );
    assert!(!pid_is_alive(pid));
}

#[test]
fn stop_during_boot_aborts_ready_wait_and_leaves_no_child() {
    let dir = TempDir::new();
    let entry = dir.script(
        "slow-ready-kernel.cjs",
        r#"
__fs.writeFileSync(`${__file}.pid`, String(process.pid));
setTimeout(() => {
  console.log(JSON.stringify({ type: 'studio-kernel-ready', url: 'http://127.0.0.1:1' }));
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
}, 400);
"#,
    );
    let manager = Arc::new(KernelManager::new());
    manager.start_boot(dir.config(entry.clone()));
    let wait_pid = Instant::now() + Duration::from_secs(3);
    let pid = loop {
        if let Some(pid) = manager.kernel_pid() {
            break pid;
        }
        assert!(Instant::now() < wait_pid, "kernel never spawned");
        std::thread::sleep(Duration::from_millis(10));
    };
    manager.stop(Instant::now() + Duration::from_secs(2));
    assert!(manager.kernel_info().is_err());
    assert!(!pid_is_alive(pid));
}

#[test]
fn start_boot_runs_legacy_cleanup_off_calling_thread_without_holding_lock() {
    use std::net::TcpListener;

    let dir = TempDir::new();
    // Accept the legacy shutdown RPC and never answer so cleanup blocks for the full RPC timeout.
    let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
    let port = listener.local_addr().expect("addr").port();
    std::thread::spawn(move || {
        let mut held = Vec::new();
        for stream in listener.incoming().take(2).flatten() {
            held.push(stream);
        }
        std::thread::sleep(Duration::from_secs(2));
    });
    std::fs::write(
        dir.0.join("kernel-daemon.json"),
        serde_json::json!({
            "pid": std::process::id(),
            "url": format!("http://127.0.0.1:{port}"),
            "token": "legacy-token",
            "db_path": dir.0.join("studio.db").to_string_lossy(),
        })
        .to_string(),
    )
    .expect("registration");
    let entry = dir.script("never-ready.cjs", "setInterval(() => {}, 1000);");
    let mut config = dir.config(entry);
    config.legacy_timeouts.rpc = Duration::from_millis(800);
    config.legacy_timeouts.exit_poll = Duration::from_millis(200);
    let manager = Arc::new(KernelManager::new());
    let caller = std::thread::current().id();

    let started = Instant::now();
    manager.start_boot(config);
    assert!(
        started.elapsed() < Duration::from_millis(200),
        "start_boot blocked caller: {:?}",
        started.elapsed()
    );
    let wait_thread = Instant::now() + Duration::from_secs(2);
    let boot_thread = loop {
        if let Some(id) = manager.boot_thread_id() {
            break id;
        }
        assert!(Instant::now() < wait_thread, "boot thread never started");
        std::thread::sleep(Duration::from_millis(5));
    };
    assert_ne!(
        boot_thread, caller,
        "cleanup must not run on the calling thread"
    );

    // While cleanup is blocked in the hung RPC, state accessors must not block on a lock.
    let probe_started = Instant::now();
    assert_eq!(manager.ready_info(), None);
    assert!(manager.cached_result().is_none());
    assert!(probe_started.elapsed() < Duration::from_millis(100));

    manager.stop(Instant::now() + Duration::from_secs(2));
    assert!(manager.kernel_info().is_err());
}

#[test]
fn initial_boot_failures_neither_retry_nor_emit_events() {
    for (body, code) in [
        (
            "console.log(JSON.stringify({ type: 'studio-kernel-error', code: 'backup_failed', message: 'no backup' })); process.exit(1);",
            KernelErrorCode::BackupFailed,
        ),
        (
            "console.log(JSON.stringify({ type: 'studio-kernel-error', code: 'db_corrupt', message: 'corrupt' })); process.exit(1);",
            KernelErrorCode::DbCorrupt,
        ),
        ("process.exit(3);", KernelErrorCode::SpawnFailed),
    ] {
        let dir = TempDir::new();
        let spawns = dir.0.join("spawns");
        let script = format!(
            "__fs.writeFileSync({spawns:?}, String(Number(__fs.existsSync({spawns:?}) ? __fs.readFileSync({spawns:?}, 'utf8') : '0') + 1));\n{body}",
            spawns = spawns.to_string_lossy()
        );
        let config = dir.config(dir.script("fail.cjs", &script));
        let manager = Arc::new(KernelManager::new());
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink_events = Arc::clone(&events);
        manager.set_event_sink(Arc::new(move |event| {
            sink_events.lock().expect("events").push(event);
        }));
        manager.start_boot(config);
        let error = manager.kernel_info().unwrap_err();
        assert_eq!(error.code, code);
        assert_eq!(manager.kernel_pid(), None);
        assert_eq!(fs::read_to_string(&spawns).expect("spawns"), "1", "{code:?}");
        assert!(events.lock().expect("events").is_empty(), "{code:?}");
    }
}

#[test]
fn restored_from_backup_passes_through_boot_to_kernel_info() {
    let dir = TempDir::new();
    let entry = dir.script(
        "restored.cjs",
        r#"
console.log(JSON.stringify({
  type: 'studio-kernel-ready',
  url: 'http://127.0.0.1:5',
  restored_from_backup: { backup_file: 'studio-20261220T010203Z-0.7.12-to-0.8.0.db', created_at: 1760000000000 },
}));
process.stdin.resume();
process.stdin.on('end', () => process.exit(0));
"#,
    );
    let manager = KernelManager::new();
    let info = manager.boot_blocking(&dir.config(entry)).expect("boot");
    let restored = info.restored_from_backup.clone().expect("restored");
    assert_eq!(
        restored.backup_file,
        "studio-20261220T010203Z-0.7.12-to-0.8.0.db"
    );
    assert_eq!(restored.created_at, 1_760_000_000_000);
    assert_eq!(manager.ready_info(), Some(info));
    manager.stop(Instant::now() + Duration::from_secs(2));
}
