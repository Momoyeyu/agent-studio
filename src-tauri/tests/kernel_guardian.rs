#![cfg(unix)]

use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

use agent_studio_lib::process_util::pid_is_alive;
use serde_json::{json, Value};

struct IsolatedDir(PathBuf);

impl IsolatedDir {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("as-tauri-guardian-{}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).expect("create isolated dir");
        Self(path)
    }
}

impl Drop for IsolatedDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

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

struct SmokeShell {
    child: Child,
    lines: mpsc::Receiver<Value>,
    raw_stdout: Arc<std::sync::Mutex<String>>,
    stderr: Arc<std::sync::Mutex<String>>,
    kernel_pid: Arc<AtomicU32>,
    _guard: KernelPidGuard,
}

impl SmokeShell {
    fn spawn(home: &Path, db_path: &Path, entry: &Path) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_agent-studio"))
            .arg("--kernel-smoke")
            .env("AGENT_STUDIO_HOME", home)
            .env("AGENT_STUDIO_SKILL_HOME", home.join("skill-home"))
            .env("AGENT_STUDIO_DB", db_path)
            .env("AGENT_STUDIO_KERNEL_ENTRY", entry)
            .env_remove("AGENT_STUDIO_NODE")
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn shell smoke");
        let stdout = child.stdout.take().expect("stdout");
        let (tx, rx) = mpsc::channel();
        let raw_stdout = Arc::new(std::sync::Mutex::new(String::new()));
        let raw_sink = Arc::clone(&raw_stdout);
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                {
                    let mut guard = raw_sink.lock().expect("raw");
                    guard.push_str(&line);
                    guard.push('\n');
                }
                if let Ok(value) = serde_json::from_str::<Value>(line.trim()) {
                    if value.get("type").is_some() && tx.send(value).is_err() {
                        break;
                    }
                }
            }
        });
        let stderr = Arc::new(std::sync::Mutex::new(String::new()));
        let sink = Arc::clone(&stderr);
        let shell_stderr = child.stderr.take().expect("stderr");
        std::thread::spawn(move || {
            for line in BufReader::new(shell_stderr).lines().map_while(Result::ok) {
                let mut guard = sink.lock().expect("stderr");
                guard.push_str(&line);
                guard.push('\n');
            }
        });
        let kernel_pid = Arc::new(AtomicU32::new(0));
        Self {
            child,
            lines: rx,
            raw_stdout,
            stderr,
            _guard: KernelPidGuard(Arc::clone(&kernel_pid)),
            kernel_pid,
        }
    }

    fn next_event(&mut self, kind: &str, timeout: Duration) -> Value {
        let deadline = Instant::now() + timeout;
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let value = self.lines.recv_timeout(remaining).unwrap_or_else(|error| {
                let status = self.child.try_wait().expect("try_wait");
                let stderr = self.stderr.lock().expect("stderr").clone();
                let stdout = self.raw_stdout.lock().expect("raw").clone();
                panic!("waiting for {kind} failed ({error}); shell status={status:?}; stdout:\n{stdout}\nstderr:\n{stderr}");
            });
            if value["type"] == kind {
                if let Some(pid) = value["kernel_pid"].as_u64() {
                    self.kernel_pid.store(pid as u32, Ordering::SeqCst);
                }
                return value;
            }
            if value["type"] == "studio-shell-error" {
                let stderr = self.stderr.lock().expect("stderr").clone();
                panic!(
                    "unexpected shell error while waiting for {kind}: {value}; stderr:\n{stderr}"
                );
            }
        }
    }
}

impl Drop for SmokeShell {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn rpc(url: &str, token: &str, method: &str, body: &Value) -> Value {
    let payload = body.to_string();
    let address = url.trim_start_matches("http://");
    let mut stream = TcpStream::connect(address).expect("connect kernel");
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .expect("timeout");
    let request = format!(
        "POST /rpc/{method} HTTP/1.1\r\nHost: {address}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{payload}",
        payload.len()
    );
    stream.write_all(request.as_bytes()).expect("write request");
    let mut response = String::new();
    stream.read_to_string(&mut response).expect("read response");
    assert!(response.starts_with("HTTP/1.1 200"), "{method}: {response}");
    let json_start = response.find("\r\n\r\n").expect("body") + 4;
    let parsed: Value = serde_json::from_str(&response[json_start..]).expect("rpc json");
    assert_eq!(parsed["ok"], true, "{method}: {parsed}");
    parsed["data"].clone()
}

fn poll_until<T>(timeout: Duration, mut probe: impl FnMut() -> Option<T>) -> T {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(value) = probe() {
            return value;
        }
        assert!(
            Instant::now() < deadline,
            "poll timed out after {timeout:?}"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn sigkill_exact(pid: u32) {
    let status = Command::new("/bin/kill")
        .args(["-9", &pid.to_string()])
        .status()
        .expect("sigkill");
    assert!(status.success());
}

fn echo_history(url: &str, token: &str, node_id: &str) -> Value {
    rpc(
        url,
        token,
        "terminal.history",
        &json!({ "node_id": node_id }),
    )
}

fn inbox_bodies(url: &str, token: &str, task_id: &str, node_id: &str, body: &str) -> Vec<String> {
    rpc(
        url,
        token,
        "message.inbox",
        &json!({ "task_id": task_id, "node_id": node_id }),
    )
    .as_array()
    .expect("inbox array")
    .iter()
    .filter(|message| message["body"] == body)
    .map(|message| message["id"].as_str().expect("id").to_string())
    .collect()
}

// Real kernel + real shell: exact-PID SIGKILL of a ready kernel triggers G3 auto-restart with new
// credentials; disk logs keep pre-crash output, boot-B offsets stay monotonic, and persisted
// messages are neither lost nor re-delivered.
#[test]
fn guardian_restarts_sigkilled_kernel_preserving_output_and_messages() {
    let entry = Path::new(env!("CARGO_MANIFEST_DIR")).join("../out/main/kernel/index.js");
    assert!(entry.exists(), "run `pnpm build` before `cargo test`");
    let dir = IsolatedDir::new();
    let home = dir.0.join("home");
    let project_root = dir.0.join("project");
    fs::create_dir_all(&home).expect("home");
    fs::create_dir_all(&project_root).expect("project");
    let db_path = home.join("studio.db");
    let echo_script = dir.0.join("echo.mjs");
    fs::write(
        &echo_script,
        "process.stdin.setEncoding('utf8')\nlet buf = ''\nprocess.stdin.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\\n')) >= 0) { const line = buf.slice(0, i).replace(/\\r$/, ''); buf = buf.slice(i + 1); if (line.startsWith('MARK:')) process.stdout.write(`ECHO:${line}\\n`) } })\nsetInterval(() => {}, 1000)\n",
    )
    .expect("echo script");

    let mut shell = SmokeShell::spawn(&home, &db_path, &entry);
    let first = shell.next_event("studio-shell-ready", Duration::from_secs(30));
    assert!(first.get("restarted").is_none());
    let url_a = first["url"].as_str().expect("url").to_string();
    let token_a = first["token"].as_str().expect("token").to_string();
    let pid_a = first["kernel_pid"].as_u64().expect("pid") as u32;
    let boot_a = rpc(&url_a, &token_a, "snapshot", &json!({}))["kernel_boot_id"]
        .as_str()
        .expect("boot id")
        .to_string();

    let project = rpc(
        &url_a,
        &token_a,
        "project.create",
        &json!({ "name": "Guardian", "root_dir": project_root.to_string_lossy() }),
    );
    let created = rpc(
        &url_a,
        &token_a,
        "task.create",
        &json!({
            "project_id": project["id"],
            "name": "Echo",
            "startup_command": format!("node {}", echo_script.display()),
        }),
    );
    let task_id = created["task"]["id"].as_str().expect("task id").to_string();
    let task_storage = Path::new(
        created["task"]["storage_dir"]
            .as_str()
            .expect("task storage"),
    );
    assert_eq!(
        task_storage.canonicalize().expect("task storage exists"),
        home.join("tasks")
            .join(&task_id)
            .canonicalize()
            .expect("task resides in Studio home")
    );
    assert!(!project_root.join(".agent-studio").exists());
    let node_id = created["root"]["id"].as_str().expect("node id").to_string();

    let send_marker = |url: &str, token: &str, marker: &str| {
        rpc(
            url,
            token,
            "terminal.input",
            &json!({ "node_id": node_id, "data": format!("MARK:{marker}\r") }),
        );
        poll_until(Duration::from_secs(10), || {
            let history = echo_history(url, token, &node_id);
            history["data"]
                .as_str()
                .is_some_and(|data| data.contains(&format!("ECHO:MARK:{marker}")))
                .then(|| history["total_chars"].as_u64().expect("total_chars"))
        })
    };
    let offset_a1 = send_marker(&url_a, &token_a, "ONE");
    let offset_a2 = send_marker(&url_a, &token_a, "TWO");
    assert!(offset_a2 > offset_a1, "{offset_a1} -> {offset_a2}");

    let delivered = rpc(
        &url_a,
        &token_a,
        "message.send",
        &json!({ "task_id": task_id, "target": node_id, "body": "GUARDIAN-MSG-1" }),
    );
    assert_eq!(delivered[0]["delivery"], "delivered", "{delivered}");
    let ids_before = inbox_bodies(&url_a, &token_a, &task_id, &node_id, "GUARDIAN-MSG-1");
    assert_eq!(ids_before.len(), 1);

    // Wait for the disk marker before SIGKILL so the test exercises persisted output.
    let log_path = task_storage.join("logs").join(format!("{node_id}.log"));
    poll_until(Duration::from_secs(5), || {
        fs::read_to_string(&log_path)
            .ok()
            .filter(|log| log.contains("ECHO:MARK:TWO"))
    });

    sigkill_exact(pid_a);
    let second = shell.next_event("studio-shell-ready", Duration::from_secs(30));
    assert_eq!(second["restarted"], true, "{second}");
    let url_b = second["url"].as_str().expect("url").to_string();
    let token_b = second["token"].as_str().expect("token").to_string();
    let pid_b = second["kernel_pid"].as_u64().expect("pid") as u32;
    assert_ne!(pid_b, pid_a);
    assert_ne!(url_b, url_a);
    assert_ne!(token_b, token_a);
    assert_eq!(token_b.len(), 64);

    let boot_b = rpc(&url_b, &token_b, "snapshot", &json!({}))["kernel_boot_id"]
        .as_str()
        .expect("boot id")
        .to_string();
    assert_ne!(boot_b, boot_a);
    // Pre-crash output survives the restart on disk and messages are not re-delivered.
    let log_after = fs::read_to_string(&log_path).expect("disk log after restart");
    assert!(log_after.contains("ECHO:MARK:ONE"));
    assert!(log_after.contains("ECHO:MARK:TWO"));
    assert_eq!(
        inbox_bodies(&url_b, &token_b, &task_id, &node_id, "GUARDIAN-MSG-1"),
        ids_before
    );

    // Offsets stay monotonic within the new boot once the node runs again.
    let history_b0 = echo_history(&url_b, &token_b, &node_id);
    assert_eq!(history_b0["boot_id"], boot_b.as_str());
    let offset_b0 = history_b0["total_chars"].as_u64().expect("total_chars");
    rpc(
        &url_b,
        &token_b,
        "node.restart",
        &json!({ "task_id": task_id, "target": node_id }),
    );
    let offset_b1 = send_marker(&url_b, &token_b, "THREE");
    assert!(offset_b1 > offset_b0, "{offset_b0} -> {offset_b1}");

    let delivered = rpc(
        &url_b,
        &token_b,
        "message.send",
        &json!({ "task_id": task_id, "target": node_id, "body": "GUARDIAN-MSG-2" }),
    );
    assert_eq!(delivered[0]["delivery"], "delivered", "{delivered}");
    assert_eq!(
        inbox_bodies(&url_b, &token_b, &task_id, &node_id, "GUARDIAN-MSG-1"),
        ids_before
    );
    let ids_2 = inbox_bodies(&url_b, &token_b, &task_id, &node_id, "GUARDIAN-MSG-2");
    assert_eq!(ids_2.len(), 1);
    assert_ne!(ids_2[0], ids_before[0]);
    assert!(pid_is_alive(pid_b));
}
