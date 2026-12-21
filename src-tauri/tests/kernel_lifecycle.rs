#![cfg(unix)]

use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use agent_studio_lib::process_util::pid_is_alive;

struct IsolatedHome(PathBuf);

impl IsolatedHome {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("as-tauri-smoke-{}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).expect("create isolated home");
        Self(path)
    }
}

impl Drop for IsolatedHome {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct ChildGuard(Child);

impl Drop for ChildGuard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

// Kills an orphaned kernel by exact PID only if a failed assertion leaves it running.
struct KernelPidGuard(Arc<AtomicU32>);

impl Drop for KernelPidGuard {
    fn drop(&mut self) {
        let pid = self.0.swap(0, Ordering::SeqCst);
        if pid != 0 && pid_is_alive(pid) {
            let _ = Command::new("/bin/kill")
                .args(["-9", &pid.to_string()])
                .status();
        }
    }
}

fn real_kernel_entry() -> Option<PathBuf> {
    let entry = Path::new(env!("CARGO_MANIFEST_DIR")).join("../out/main/kernel/index.js");
    entry.exists().then_some(entry)
}

fn read_lock_pid(home: &Path, timeout: Duration) -> Option<u32> {
    let deadline = Instant::now() + timeout;
    let lock_path = home.join("kernel.lock");
    while Instant::now() < deadline {
        if let Ok(raw) = fs::read_to_string(&lock_path) {
            if let Ok(value) = serde_json::from_str::<serde_json::Value>(&raw) {
                if let Some(pid) = value.get("pid").and_then(serde_json::Value::as_u64) {
                    return u32::try_from(pid).ok();
                }
            }
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    None
}

fn http_post_rpc(url: &str, token: &str, method: &str) -> String {
    let address = url.trim_start_matches("http://");
    let mut stream = TcpStream::connect(address).expect("connect kernel");
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .expect("timeout");
    let request = format!(
        "POST /rpc/{method} HTTP/1.1\r\nHost: {address}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}"
    );
    stream.write_all(request.as_bytes()).expect("write request");
    let mut response = String::new();
    stream.read_to_string(&mut response).expect("read response");
    response
}

#[test]
fn shell_boots_kernel_with_sanitized_env_and_sigkill_triggers_stdin_eof_shutdown() {
    let Some(real_entry) = real_kernel_entry() else {
        panic!("missing ../out/main/kernel/index.js; run `pnpm build` before `cargo test`");
    };
    let home = IsolatedHome::new();
    let studio_home = home.0.join("home 中文");
    fs::create_dir_all(&studio_home).expect("studio home");
    let db_path = studio_home.join("studio.db");
    let env_probe_report = home.0.join("env-probe.json");
    let probe = home.0.join("env-probe.mjs");
    let probe_source = format!(
        r#"import fs from 'node:fs'
const keys = ["CLAUDE_CODE_CHILD_SESSION","KIMI_SESSION_ID","AGENT_STUDIO_NODE_ID","AGENT_STUDIO_TOKEN","NO_COLOR","HTTP_PROXY","http_proxy","CLAUDE_CONFIG_DIR","AGENT_STUDIO_MASTER_TOKEN","AGENT_STUDIO_DB","AGENT_STUDIO_HOME","NO_PROXY","no_proxy"]
const present = Object.fromEntries(keys.map((k) => [k, Object.prototype.hasOwnProperty.call(process.env, k)]))
present.build = {{ version: process.env.AGENT_STUDIO_APP_VERSION ?? null, channel: process.env.AGENT_STUDIO_CHANNEL ?? null }}
fs.writeFileSync({report}, JSON.stringify(present))
"#,
        report = serde_json::to_string(&env_probe_report.to_string_lossy()).expect("quote")
    );
    fs::write(&probe, probe_source).expect("write probe");

    let mut shell = ChildGuard(
        Command::new(env!("CARGO_BIN_EXE_agent-studio"))
            .arg("--kernel-smoke")
            .env("AGENT_STUDIO_HOME", &studio_home)
            .env("AGENT_STUDIO_SKILL_HOME", studio_home.join("skill-home"))
            .env("AGENT_STUDIO_DB", &db_path)
            .env("AGENT_STUDIO_KERNEL_ENTRY", &real_entry)
            .env("NODE_OPTIONS", format!("--import {}", probe.display()))
            .env("AGENT_STUDIO_CHANNEL", "beta")
            .env("CLAUDE_CODE_CHILD_SESSION", "1")
            .env("KIMI_SESSION_ID", "fake-session")
            .env("AGENT_STUDIO_NODE_ID", "n-fake")
            .env("AGENT_STUDIO_TOKEN", "fake-token")
            .env("NO_COLOR", "1")
            .env("HTTP_PROXY", "http://127.0.0.1:9")
            .env("http_proxy", "http://127.0.0.1:9")
            .env("CLAUDE_CONFIG_DIR", "/keep/claude")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn shell smoke"),
    );

    let stderr_log = Arc::new(Mutex::new(String::new()));
    let stderr_sink = Arc::clone(&stderr_log);
    let mut shell_stderr = shell.0.stderr.take().expect("shell stderr");
    std::thread::spawn(move || {
        let mut buffer = String::new();
        let _ = shell_stderr.read_to_string(&mut buffer);
        if let Ok(mut sink) = stderr_sink.lock() {
            sink.push_str(&buffer);
        }
    });

    let stdout = shell.0.stdout.take().expect("shell stdout");
    let (line_tx, line_rx) = mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines() {
            let Ok(line) = line else { break };
            if line_tx.send(line).is_err() {
                break;
            }
        }
    });
    let deadline = Instant::now() + Duration::from_secs(30);
    let ready = loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        let line = line_rx.recv_timeout(remaining).unwrap_or_else(|_| {
            let stderr = stderr_log.lock().map(|log| log.clone()).unwrap_or_default();
            panic!("shell did not become ready in time; stderr:\n{stderr}");
        });
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(line.trim()) {
            if value.get("type").and_then(serde_json::Value::as_str) == Some("studio-shell-ready") {
                break value;
            }
        }
    };
    let url = ready["url"].as_str().expect("url").to_string();
    let token = ready["token"].as_str().expect("token").to_string();
    let shell_kernel_pid = ready["kernel_pid"].as_u64().expect("kernel_pid") as u32;
    assert!(url.starts_with("http://127.0.0.1:"), "{url}");
    assert_eq!(token.len(), 64);
    assert!(token
        .bytes()
        .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
    // Channel is a compile-time constant; runtime AGENT_STUDIO_CHANNEL must not flip it.
    assert_eq!(
        ready["channel"],
        agent_studio_lib::release_channel::ReleaseIdentity::current()
            .channel
            .as_str()
    );

    let response = http_post_rpc(&url, &token, "snapshot");
    assert!(response.starts_with("HTTP/1.1 200"), "{response}");
    assert!(response.contains("\"ok\":true"), "{response}");

    let probe: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(&env_probe_report).expect("env probe"))
            .expect("probe json");
    for stripped in [
        "CLAUDE_CODE_CHILD_SESSION",
        "KIMI_SESSION_ID",
        "AGENT_STUDIO_NODE_ID",
        "AGENT_STUDIO_TOKEN",
        "NO_COLOR",
        "HTTP_PROXY",
        "http_proxy",
    ] {
        assert_eq!(probe[stripped], false, "{stripped} leaked into kernel");
    }
    for kept in [
        "CLAUDE_CONFIG_DIR",
        "AGENT_STUDIO_MASTER_TOKEN",
        "AGENT_STUDIO_DB",
        "AGENT_STUDIO_HOME",
        "NO_PROXY",
        "no_proxy",
    ] {
        assert_eq!(probe[kept], true, "{kept} missing from kernel");
    }
    // G1 build identity is shell-injected from compile-time identity, overriding inherited `beta`.
    assert_eq!(probe["build"]["version"], env!("CARGO_PKG_VERSION"));
    assert_eq!(
        probe["build"]["channel"],
        agent_studio_lib::release_channel::ReleaseIdentity::current()
            .channel
            .as_str()
    );

    let lock_pid = read_lock_pid(&studio_home, Duration::from_secs(5)).expect("kernel.lock pid");
    assert_eq!(lock_pid, shell_kernel_pid);
    assert!(pid_is_alive(lock_pid));
    let guard_pid = Arc::new(AtomicU32::new(lock_pid));
    let _kernel_guard = KernelPidGuard(Arc::clone(&guard_pid));

    let shell_pid = shell.0.id();
    let status = Command::new("/bin/kill")
        .args(["-9", &shell_pid.to_string()])
        .status()
        .expect("sigkill shell");
    assert!(status.success());
    let _ = shell.0.wait();

    let exit_deadline = Instant::now() + Duration::from_secs(12);
    while pid_is_alive(lock_pid) && Instant::now() < exit_deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(
        !pid_is_alive(lock_pid),
        "kernel {lock_pid} survived shell SIGKILL instead of exiting on stdin EOF"
    );
    guard_pid.store(0, Ordering::SeqCst);
    let lock_deadline = Instant::now() + Duration::from_secs(2);
    while studio_home.join("kernel.lock").exists() && Instant::now() < lock_deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(
        !studio_home.join("kernel.lock").exists(),
        "kernel.lock remained; kernel did not finish graceful shutdown"
    );
}
