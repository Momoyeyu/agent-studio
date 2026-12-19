mod normalize;
mod paths;

use std::collections::HashSet;
use std::io::{ErrorKind, Read};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use normalize::join_path;
use paths::{
    push_bundled_candidates, push_unix_candidates, push_windows_candidates, requires_existing_path,
};

pub const NODE_NOT_FOUND_MESSAGE: &str = "Agent Studio requires Node.js 24+ to run its local kernel. Install Node 24 or set AGENT_STUDIO_NODE.";

const MIN_NODE_MAJOR: u32 = 24;
const PROBE_TIMEOUT: Duration = Duration::from_millis(3000);
const WHERE_TIMEOUT: Duration = Duration::from_millis(3000);
pub const TASKKILL_TIMEOUT: Duration = Duration::from_millis(5000);
const NODE_VERSION_SCRIPT: &str = r#"process.versions.node.split(".")[0]"#;
const MAX_PROBE_STDOUT_BYTES: u64 = 4096;
const POST_EXIT_DRAIN_TIMEOUT: Duration = Duration::from_millis(500);
const POLL_INTERVAL: Duration = Duration::from_millis(10);
const PROBE_STRIPPED_ENV_KEYS: [&str; 5] = [
    "NODE_OPTIONS",
    "NODE_PATH",
    "NODE_REPL_EXTERNAL_MODULE",
    "ELECTRON_RUN_AS_NODE",
    "ELECTRON_NO_ASAR",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HostPlatform {
    Windows,
    Unix,
}

impl HostPlatform {
    const fn current() -> Self {
        if cfg!(windows) {
            Self::Windows
        } else {
            Self::Unix
        }
    }

    const fn is_windows(self) -> bool {
        matches!(self, Self::Windows)
    }

    const fn path_delimiter(self) -> char {
        if self.is_windows() {
            ';'
        } else {
            ':'
        }
    }

    const fn node_binary(self) -> &'static str {
        if self.is_windows() {
            "node.exe"
        } else {
            "node"
        }
    }
}

trait NodeHost {
    fn platform(&self) -> HostPlatform;
    fn home(&self) -> &str;
    fn env(&self, key: &str) -> Option<String>;
    fn path_exists(&self, path: &str) -> bool;
    fn list_dir(&self, path: &str) -> Option<Vec<String>>;
    fn where_node(&self) -> Vec<String>;
    fn probe_major(&self, candidate: &str) -> u32;
    fn resource_dir(&self) -> Option<&str> {
        None
    }
}

struct SystemHost {
    platform: HostPlatform,
    home: String,
    resource_dir: Option<String>,
}

impl SystemHost {
    fn new(resource_dir: Option<&Path>) -> Self {
        Self {
            platform: HostPlatform::current(),
            home: std::env::home_dir()
                .map(|path| path.to_string_lossy().into_owned())
                .unwrap_or_default(),
            resource_dir: resource_dir
                .filter(|path| !path.as_os_str().is_empty())
                .map(|path| path.to_string_lossy().into_owned()),
        }
    }
}

impl NodeHost for SystemHost {
    fn platform(&self) -> HostPlatform {
        self.platform
    }

    fn home(&self) -> &str {
        &self.home
    }

    fn env(&self, key: &str) -> Option<String> {
        std::env::var_os(key).map(|value| decode_env(&value))
    }

    fn path_exists(&self, path: &str) -> bool {
        Path::new(path).exists()
    }

    fn list_dir(&self, path: &str) -> Option<Vec<String>> {
        let entries = std::fs::read_dir(path).ok()?;
        Some(
            entries
                .filter_map(Result::ok)
                .map(|entry| entry.file_name().to_string_lossy().into_owned())
                .collect(),
        )
    }

    fn where_node(&self) -> Vec<String> {
        where_node_windows()
    }

    fn probe_major(&self, candidate: &str) -> u32 {
        probe_node_major(candidate, PROBE_TIMEOUT)
    }

    fn resource_dir(&self) -> Option<&str> {
        self.resource_dir.as_deref()
    }
}

pub fn find_node24(resource_dir: Option<&Path>) -> Result<String, String> {
    find_node24_with(&SystemHost::new(resource_dir))
}

fn find_node24_with(host: &impl NodeHost) -> Result<String, String> {
    let is_windows = host.platform().is_windows();
    let mut seen = HashSet::new();
    if let Some(found) = probe_candidates(host, candidate_node_paths(host), &mut seen) {
        return Ok(found);
    }
    if is_windows {
        if let Some(found) = probe_candidates(host, host.where_node(), &mut seen) {
            return Ok(found);
        }
    }
    Err(NODE_NOT_FOUND_MESSAGE.to_string())
}

fn probe_candidates(
    host: &impl NodeHost,
    candidates: Vec<String>,
    seen: &mut HashSet<String>,
) -> Option<String> {
    let is_windows = host.platform().is_windows();
    for candidate in candidates {
        let key = if is_windows {
            candidate.to_lowercase()
        } else {
            candidate.clone()
        };
        if !seen.insert(key) {
            continue;
        }
        if requires_existing_path(&candidate) && !host.path_exists(&candidate) {
            continue;
        }
        // Rust spawns `.cmd`/`.bat` through `cmd.exe /c`, unlike Node `execFile` which rejects them.
        if is_windows && has_extension(&candidate, b".cmd")
            || is_windows && has_extension(&candidate, b".bat")
        {
            continue;
        }
        if host.probe_major(&candidate) >= MIN_NODE_MAJOR {
            return Some(candidate);
        }
    }
    None
}

fn has_extension(path: &str, extension: &[u8]) -> bool {
    let bytes = path.as_bytes();
    bytes.len() >= extension.len()
        && bytes[bytes.len() - extension.len()..].eq_ignore_ascii_case(extension)
}

fn candidate_node_paths(host: &impl NodeHost) -> Vec<String> {
    let platform = host.platform();
    let mut candidates = Vec::new();
    if let Some(explicit) = host
        .env("AGENT_STUDIO_NODE")
        .filter(|value| !value.is_empty())
    {
        candidates.push(explicit);
    }
    push_bundled_candidates(platform, host.resource_dir(), &mut candidates);
    let path_value = host.env("PATH").unwrap_or_default();
    for dir in path_value
        .split(platform.path_delimiter())
        .filter(|dir| !dir.is_empty())
    {
        candidates.push(join_path(platform, dir, &[platform.node_binary()]));
    }
    if platform.is_windows() {
        push_windows_candidates(host, &mut candidates);
        return candidates;
    }
    push_unix_candidates(host, &mut candidates);
    candidates
}

fn decode_env(value: &std::ffi::OsStr) -> String {
    value.to_string_lossy().into_owned()
}

pub(crate) fn trim_js_whitespace(value: &str) -> &str {
    value.trim_matches(|c: char| (c.is_whitespace() && c != '\u{0085}') || c == '\u{FEFF}')
}

fn parse_node_major(stdout: &str) -> u32 {
    // Deliberately stricter than JS `Number()` for non-Node output (`0x18`, `Infinity`, `24.5`).
    let Ok(value) = trim_js_whitespace(stdout).parse::<f64>() else {
        return 0;
    };
    if !value.is_finite() || value < 0.0 || value.fract() != 0.0 {
        return 0;
    }
    if value >= f64::from(u32::MAX) {
        return u32::MAX;
    }
    value as u32
}

fn probe_node_major(candidate: &str, timeout: Duration) -> u32 {
    let Some(stdout) = run_with_timeout(candidate, &["-p", NODE_VERSION_SCRIPT], timeout) else {
        return 0;
    };
    parse_node_major(&stdout)
}

fn taskkill_args(pid: u32) -> Option<[String; 4]> {
    if pid <= 1 || pid == std::process::id() {
        return None;
    }
    Some([
        "/pid".to_string(),
        pid.to_string(),
        "/T".to_string(),
        "/F".to_string(),
    ])
}

pub fn kill_process_tree_windows(pid: u32) {
    kill_process_tree_windows_with_timeout(pid, TASKKILL_TIMEOUT);
}

pub fn kill_process_tree_windows_with_timeout(pid: u32, timeout: Duration) {
    let Some(args) = taskkill_args(pid) else {
        return;
    };
    #[cfg(windows)]
    {
        let arg_refs: Vec<&str> = args.iter().map(String::as_str).collect();
        run_silent_with_timeout("taskkill", &arg_refs, timeout);
    }
    #[cfg(not(windows))]
    {
        let _ = (args, timeout);
    }
}

fn where_node_windows() -> Vec<String> {
    let Some(stdout) = run_with_timeout("where.exe", &["node"], WHERE_TIMEOUT) else {
        return Vec::new();
    };
    parse_where_output(&stdout)
}

fn parse_where_output(stdout: &str) -> Vec<String> {
    stdout
        .lines()
        .map(trim_js_whitespace)
        .filter(|line| !line.is_empty() && has_extension(line, b".exe"))
        .map(str::to_string)
        .collect()
}

fn hidden_command(program: &str, args: &[&str]) -> Command {
    let mut command = Command::new(program);
    command.args(args).stdin(Stdio::null());
    for key in PROBE_STRIPPED_ENV_KEYS {
        command.env_remove(key);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

fn terminate_and_reap(child: &mut Child) {
    if child.kill().is_ok() {
        let _ = child.wait();
    } else {
        let _ = child.try_wait();
    }
}

fn wait_until_exit(child: &mut Child, timeout: Duration) -> Option<std::process::ExitStatus> {
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Some(status),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(POLL_INTERVAL),
            Ok(None) => {
                terminate_and_reap(child);
                return None;
            }
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            // The child may already be reaped elsewhere; never signal a possibly recycled PID.
            Err(_) => return None,
        }
    }
}

#[cfg(windows)]
fn run_silent_with_timeout(program: &str, args: &[&str], timeout: Duration) {
    let mut command = hidden_command(program, args);
    command.stdout(Stdio::null()).stderr(Stdio::null());
    if let Ok(mut child) = command.spawn() {
        let _ = wait_until_exit(&mut child, timeout);
    }
}

pub(crate) fn run_with_timeout(program: &str, args: &[&str], timeout: Duration) -> Option<String> {
    let mut command = hidden_command(program, args);
    command.stdout(Stdio::piped()).stderr(Stdio::null());
    let mut child = command.spawn().ok()?;
    let Some(stdout_pipe) = child.stdout.take() else {
        terminate_and_reap(&mut child);
        return None;
    };
    let buffer = Arc::new(Mutex::new(Vec::new()));
    let writer = Arc::clone(&buffer);
    let reader = std::thread::Builder::new().spawn(move || {
        let mut limited = stdout_pipe.take(MAX_PROBE_STDOUT_BYTES);
        let mut chunk = [0_u8; 512];
        while let Ok(read) = limited.read(&mut chunk) {
            if read == 0 {
                return;
            }
            if let Ok(mut guard) = writer.lock() {
                guard.extend_from_slice(&chunk[..read]);
            }
        }
    });
    let Ok(reader) = reader else {
        terminate_and_reap(&mut child);
        return None;
    };
    let status = wait_until_exit(&mut child, timeout)?;
    if !status.success() {
        return None;
    }
    // Match Node `execFile`: if a grandchild keeps stdout open after a clean exit, use what arrived.
    // Without `poll(2)`, the detached reader exits once that grandchild closes stdout or 4 KiB arrive.
    let drain_deadline = Instant::now() + POST_EXIT_DRAIN_TIMEOUT;
    while !reader.is_finished() && Instant::now() < drain_deadline {
        std::thread::sleep(POLL_INTERVAL);
    }
    if reader.is_finished() {
        let _ = reader.join();
    }
    let bytes = buffer.lock().ok()?.clone();
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

#[cfg(test)]
mod tests;
