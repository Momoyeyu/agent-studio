use super::*;
use std::sync::atomic::{AtomicU32, Ordering};

static NEXT_DIR: AtomicU32 = AtomicU32::new(0);

struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Self {
        let id = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
        let path =
            std::env::temp_dir().join(format!("as-legacy-cleanup-{}-{id}", std::process::id()));
        std::fs::create_dir_all(&path).expect("mkdir");
        Self(path)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn fast_timeouts() -> LegacyCleanupTimeouts {
    LegacyCleanupTimeouts {
        rpc: Duration::from_millis(400),
        exit_poll: Duration::from_millis(300),
        poll_interval: Duration::from_millis(20),
        cmdline_probe: Duration::from_millis(1000),
        post_signal: Duration::from_millis(500),
    }
}

fn write_registration(path: &Path, value: &serde_json::Value) {
    std::fs::write(path, serde_json::to_string(value).expect("json")).expect("write");
}

#[test]
fn rejects_malformed_registrations_and_accepts_valid_one() {
    let dir = TempDir::new();
    let file = dir.0.join("kernel-daemon.json");
    assert!(read_legacy_daemon_registration(&file).is_none());
    for raw in [
        "{broken",
        "null",
        r#"{"pid":-1,"url":"http://127.0.0.1:1","token":"t","db_path":"/a"}"#,
        r#"{"pid":1.5,"url":"http://127.0.0.1:1","token":"t","db_path":"/a"}"#,
        r#"{"pid":12,"url":"http://10.0.0.2:12345","token":"t","db_path":"/a"}"#,
        r#"{"pid":12,"url":"https://127.0.0.1:12345","token":"t","db_path":"/a"}"#,
        r#"{"pid":12,"url":"http://127.0.0.1:12345","token":"","db_path":"/a"}"#,
        r#"{"pid":12,"url":"http://127.0.0.1:12345","token":"t","db_path":""}"#,
    ] {
        std::fs::write(&file, raw).expect("write");
        assert!(read_legacy_daemon_registration(&file).is_none(), "{raw}");
    }
    write_registration(
        &file,
        &serde_json::json!({
            "pid": 4321,
            "url": "http://127.0.0.1:45678",
            "token": "tok",
            "db_path": "/data/studio.db",
            "extra": "ignored"
        }),
    );
    let (registration, pid) = read_legacy_daemon_registration(&file).expect("valid");
    assert_eq!(pid, 4321);
    assert_eq!(registration.db_path, "/data/studio.db");
}

#[test]
fn matches_legacy_kernel_command_lines() {
    assert!(is_legacy_kernel_command(
        "node /app/kernel/index.js --daemon"
    ));
    assert!(is_legacy_kernel_command(r"node C:\app\kernel\index.mjs"));
    assert!(is_legacy_kernel_command(
        "node /app/out/main/kernel/index.ts"
    ));
    assert!(is_legacy_kernel_command("/usr/bin/node --daemon"));
    // Matches TS `/kernel[\\/]index\.(?:m?js|ts)/`, which has no trailing boundary.
    assert!(is_legacy_kernel_command("vim kernel/index.jsx"));
    assert!(!is_legacy_kernel_command("node /app/server.js"));
    assert!(!is_legacy_kernel_command("node /app/kernel/index.cjs"));
    assert!(!is_legacy_kernel_command(""));
}

#[test]
fn parses_ps_identity_and_rejects_recycled_or_non_node_processes() {
    use std::time::SystemTime;

    let (elapsed, comm) =
        parse_ps_etime_comm("02:03:04 /Applications/Agent Studio.app/Contents/MacOS/node\n")
            .expect("spaced path");
    assert_eq!(comm, "/Applications/Agent Studio.app/Contents/MacOS/node");
    assert_eq!(elapsed, Duration::from_secs(2 * 3600 + 3 * 60 + 4));
    assert_eq!(
        parse_ps_etime_comm("40-15:28:42 /sbin/launchd")
            .expect("days")
            .0,
        Duration::from_secs(40 * 86_400 + 15 * 3600 + 28 * 60 + 42)
    );
    assert_eq!(
        parse_ps_etime_comm("00:05 node").map(|(d, _)| d),
        Some(Duration::from_secs(5))
    );
    for bad in [
        "",
        "   ",
        "00:01",
        "00:01   ",
        "+1:00 node",
        "1:60 node",
        "1:2:3:4 node",
        "-1:00 node",
    ] {
        assert!(parse_ps_etime_comm(bad).is_none(), "{bad:?}");
    }

    assert!(exe_basename_is_node("/usr/local/bin/node"));
    assert!(exe_basename_is_node("node"));
    assert!(exe_basename_is_node(r"C:\Program Files\nodejs\node.exe"));
    assert!(!exe_basename_is_node("/usr/bin/vim"));
    assert!(!exe_basename_is_node("/opt/node-gui/bin/electron"));

    let mtime = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
    let now = mtime + Duration::from_secs(120);
    // Started 20s before the registration write (now - 140s = mtime - 20s): genuine daemon.
    assert_eq!(
        started_after_registration(Duration::from_secs(140), now, mtime),
        Some(false)
    );
    // Started 10s after the registration write (now - 110s = mtime + 10s): recycled PID.
    assert_eq!(
        started_after_registration(Duration::from_secs(110), now, mtime),
        Some(true)
    );
    // Within ±2s tolerance on either side: accepted as the same process.
    for elapsed in [119, 121] {
        assert_eq!(
            started_after_registration(Duration::from_secs(elapsed), now, mtime),
            Some(false),
            "{elapsed}"
        );
    }
    // Clock underflow is ambiguous and must fail closed.
    assert_eq!(
        started_after_registration(Duration::MAX, SystemTime::UNIX_EPOCH, mtime),
        None
    );
}

#[test]
fn removes_malformed_and_dead_registrations_but_keeps_other_db() {
    let dir = TempDir::new();
    let db = dir.0.join("studio.db");
    let reg_path = legacy_daemon_registration_path(&db);
    let agent = crate::kernel_proc::loopback_http_agent(Duration::from_millis(200));

    std::fs::write(&reg_path, "{broken").expect("write");
    cleanup_legacy_kernel_daemon(&db, &agent, fast_timeouts(), &AtomicBool::new(false));
    assert!(!reg_path.exists());

    write_registration(
        &reg_path,
        &serde_json::json!({
            "pid": std::process::id(),
            "url": "http://127.0.0.1:1",
            "token": "tok",
            "db_path": dir.0.join("other.db").to_string_lossy(),
        }),
    );
    cleanup_legacy_kernel_daemon(&db, &agent, fast_timeouts(), &AtomicBool::new(false));
    assert!(
        reg_path.exists(),
        "registration for another DB must stay untouched"
    );

    write_registration(
        &reg_path,
        &serde_json::json!({
            "pid": i64::from(u32::MAX) - 1,
            "url": "http://127.0.0.1:1",
            "token": "tok",
            "db_path": db.to_string_lossy(),
        }),
    );
    cleanup_legacy_kernel_daemon(&db, &agent, fast_timeouts(), &AtomicBool::new(false));
    assert!(
        !reg_path.exists(),
        "dead pid registration should be removed"
    );
}

#[cfg(unix)]
mod unix_live {
    use super::*;
    use crate::process_util::pid_is_alive;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::process::{Command, Stdio};

    #[test]
    fn posts_shutdown_to_registered_daemon_and_keeps_file_while_alive() {
        let dir = TempDir::new();
        let db = dir.0.join("studio.db");
        std::fs::write(&db, "").expect("touch db");
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let (tx, rx) = std::sync::mpsc::channel();
        let server = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0_u8; 2048];
                let read = stream.read(&mut buf).unwrap_or(0);
                let request = String::from_utf8_lossy(&buf[..read]).to_string();
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\ncontent-length: 21\r\n\r\n{\"ok\":true,\"data\":{}}",
                );
                let _ = tx.send(request);
            }
        });
        write_registration(
            &legacy_daemon_registration_path(&db),
            &serde_json::json!({
                "pid": std::process::id(),
                "url": format!("http://127.0.0.1:{port}"),
                "token": "legacy-token",
                "db_path": db.to_string_lossy(),
            }),
        );
        let agent = crate::kernel_proc::loopback_http_agent(Duration::from_millis(500));
        cleanup_legacy_kernel_daemon(&db, &agent, fast_timeouts(), &AtomicBool::new(false));
        server.join().expect("server thread");
        let request = rx.recv().expect("request");
        assert!(request.starts_with("POST /rpc/shutdown HTTP/1.1"));
        assert!(request.contains("Bearer legacy-token"));
        assert!(
            legacy_daemon_registration_path(&db).exists(),
            "still-alive pid keeps its registration"
        );
    }

    #[test]
    fn escalates_to_sigterm_for_verified_stubborn_kernel_process() {
        let dir = TempDir::new();
        let db = dir.0.join("studio.db");
        let node = crate::node_runtime::find_node24(None).expect("node 24");
        let fake_kernel_dir = dir.0.join("kernel");
        std::fs::create_dir_all(&fake_kernel_dir).expect("mkdir");
        let entry = fake_kernel_dir.join("index.js");
        std::fs::write(&entry, "setInterval(() => {}, 1000)\n").expect("write");
        let child = Command::new(node)
            .arg(&entry)
            .arg("--daemon")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn fake daemon");
        let pid = child.id();
        // Reap immediately on exit so `kill(pid, 0)` observes death rather than a zombie; the main
        // thread escalates by exact PID on timeout so a regression can never hang the test.
        let (reaped_tx, reaped_rx) = std::sync::mpsc::channel::<()>();
        std::thread::spawn(move || {
            let mut child = child;
            let _ = child.wait();
            let _ = reaped_tx.send(());
        });
        let reg_path = legacy_daemon_registration_path(&db);
        write_registration(
            &reg_path,
            &serde_json::json!({
                "pid": pid,
                "url": "http://127.0.0.1:1",
                "token": "tok",
                "db_path": db.to_string_lossy(),
            }),
        );
        let agent = crate::kernel_proc::loopback_http_agent(Duration::from_millis(200));
        cleanup_legacy_kernel_daemon(&db, &agent, fast_timeouts(), &AtomicBool::new(false));
        if reaped_rx.recv_timeout(Duration::from_secs(3)).is_err() {
            let _ = Command::new("/bin/kill")
                .args(["-9", &pid.to_string()])
                .status();
            let _ = reaped_rx.recv_timeout(Duration::from_secs(2));
        }
        assert!(
            !pid_is_alive(pid),
            "stubborn daemon {pid} was not terminated"
        );
        assert!(!reg_path.exists());
    }

    #[test]
    fn never_signals_unverified_recycled_pid() {
        let dir = TempDir::new();
        let db = dir.0.join("studio.db");
        let mut child = Command::new("/bin/sleep")
            .arg("30")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn sleep");
        let pid = child.id();
        let reg_path = legacy_daemon_registration_path(&db);
        write_registration(
            &reg_path,
            &serde_json::json!({
                "pid": pid,
                "url": "http://127.0.0.1:1",
                "token": "tok",
                "db_path": db.to_string_lossy(),
            }),
        );
        let agent = crate::kernel_proc::loopback_http_agent(Duration::from_millis(100));
        cleanup_legacy_kernel_daemon(&db, &agent, fast_timeouts(), &AtomicBool::new(false));
        let alive_after_cleanup = pid_is_alive(pid);
        let _ = child.kill();
        let _ = child.wait();
        assert!(
            alive_after_cleanup,
            "non-kernel process must not be signaled"
        );
        assert!(reg_path.exists());
    }

    #[test]
    fn stopping_aborts_polling_promptly_without_signaling() {
        let dir = TempDir::new();
        let db = dir.0.join("studio.db");
        let mut child = Command::new("/bin/sleep")
            .arg("30")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn sleep");
        let pid = child.id();
        let reg_path = legacy_daemon_registration_path(&db);
        write_registration(
            &reg_path,
            &serde_json::json!({
                "pid": pid,
                "url": "http://127.0.0.1:1",
                "token": "tok",
                "db_path": db.to_string_lossy(),
            }),
        );
        let timeouts = LegacyCleanupTimeouts {
            exit_poll: Duration::from_secs(9),
            ..fast_timeouts()
        };
        let agent = crate::kernel_proc::loopback_http_agent(Duration::from_millis(100));
        let stopping = AtomicBool::new(true);
        let started = Instant::now();
        cleanup_legacy_kernel_daemon(&db, &agent, timeouts, &stopping);
        let elapsed = started.elapsed();
        let alive = pid_is_alive(pid);
        let _ = child.kill();
        let _ = child.wait();
        assert!(elapsed < Duration::from_millis(200), "took {elapsed:?}");
        assert!(alive, "must not signal while quitting");
        assert!(reg_path.exists());
    }
}

#[test]
fn zero_remaining_probe_budget_fails_closed_without_probing() {
    let timeouts = fast_timeouts();
    let started = Instant::now();
    assert!(!is_legacy_kernel_process(
        std::process::id().wrapping_add(1),
        timeouts,
        Duration::ZERO,
        &AtomicBool::new(false),
        Some(std::time::SystemTime::now()),
    ));
    assert!(started.elapsed() < Duration::from_millis(50));
}
