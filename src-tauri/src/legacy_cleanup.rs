use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde::Deserialize;

#[cfg(windows)]
use crate::node_runtime::kill_process_tree_windows_with_timeout;
use crate::node_runtime::run_with_timeout;
#[cfg(not(windows))]
use crate::process_util::send_sigterm;
use crate::process_util::{pid_is_alive, registration_dir, sleep_until};

mod win_cmdline;

// Caps `rpc + exit_poll + process verification` so a slow PowerShell fallback or hung legacy
// daemon can never stall kernel boot indefinitely.
const VERIFY_BUDGET: Duration = Duration::from_secs(20);
#[cfg(windows)]
const WINDOWS_TASKKILL_BUDGET: Duration = Duration::from_secs(5);

#[derive(Debug, Clone, Copy)]
pub struct LegacyCleanupTimeouts {
    pub rpc: Duration,
    pub exit_poll: Duration,
    pub poll_interval: Duration,
    pub cmdline_probe: Duration,
    pub post_signal: Duration,
}

impl Default for LegacyCleanupTimeouts {
    fn default() -> Self {
        Self {
            rpc: Duration::from_millis(4000),
            exit_poll: Duration::from_millis(9000),
            poll_interval: Duration::from_millis(100),
            cmdline_probe: Duration::from_millis(2000),
            post_signal: Duration::from_millis(2000),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct LegacyDaemonRegistration {
    pub pid: i64,
    pub url: String,
    pub token: String,
    pub db_path: String,
}

impl LegacyDaemonRegistration {
    fn validated_pid(&self) -> Option<u32> {
        if self.pid <= 0 || self.pid > i64::from(u32::MAX) {
            return None;
        }
        if !self.url.starts_with("http://127.0.0.1:") {
            return None;
        }
        if self.token.is_empty() || self.db_path.is_empty() {
            return None;
        }
        u32::try_from(self.pid).ok()
    }
}

pub fn legacy_daemon_registration_path(db_path: &Path) -> PathBuf {
    registration_dir(db_path).join("kernel-daemon.json")
}

pub fn read_legacy_daemon_registration(
    file_path: &Path,
) -> Option<(LegacyDaemonRegistration, u32)> {
    let raw = std::fs::read_to_string(file_path).ok()?;
    let registration: LegacyDaemonRegistration = serde_json::from_str(&raw).ok()?;
    let pid = registration.validated_pid()?;
    Some((registration, pid))
}

// Stops a pre-0.7.7 detached kernel registered for this exact DB before spawning our child kernel.
// Never attaches, never touches registrations for another db_path, and only signals after
// confirming the pid is still a kernel process (guards against recycled PIDs). Runs on the
// background kernel-boot thread, never on the Tauri UI thread; aborts promptly when `stopping`.
pub fn cleanup_legacy_kernel_daemon(
    db_path: &Path,
    agent: &ureq::Agent,
    timeouts: LegacyCleanupTimeouts,
    stopping: &AtomicBool,
) {
    let file_path = legacy_daemon_registration_path(db_path);
    let Some((registration, pid)) = read_legacy_daemon_registration(&file_path) else {
        let _ = std::fs::remove_file(&file_path);
        return;
    };
    if !crate::process_util::paths_match(Path::new(&registration.db_path), db_path) {
        return;
    }
    if !pid_is_alive(pid) {
        let _ = std::fs::remove_file(&file_path);
        return;
    }
    if stopping.load(Ordering::SeqCst) {
        return;
    }
    let verify_deadline = Instant::now() + VERIFY_BUDGET;
    let shutdown_url = format!("{}/rpc/shutdown", registration.url.trim_end_matches('/'));
    let _ = agent
        .post(&shutdown_url)
        .header("content-type", "application/json")
        .header("authorization", &format!("Bearer {}", registration.token))
        .send("{}");
    let exited = wait_for_pid_exit(pid, timeouts.exit_poll, timeouts.poll_interval, stopping);
    if stopping.load(Ordering::SeqCst) {
        return;
    }
    if !exited && pid_is_alive(pid) {
        let remaining = verify_deadline.saturating_duration_since(Instant::now());
        if is_legacy_kernel_process(pid, timeouts, remaining, stopping) && pid_is_alive(pid) {
            #[cfg(windows)]
            kill_process_tree_windows_with_timeout(pid, WINDOWS_TASKKILL_BUDGET);
            #[cfg(not(windows))]
            send_sigterm(pid);
            let _ = wait_for_pid_exit(pid, timeouts.post_signal, timeouts.poll_interval, stopping);
        }
    }
    if !pid_is_alive(pid) {
        let _ = std::fs::remove_file(&file_path);
    }
}

fn wait_for_pid_exit(
    pid: u32,
    timeout: Duration,
    poll_interval: Duration,
    stopping: &AtomicBool,
) -> bool {
    let deadline = Instant::now() + timeout;
    while pid_is_alive(pid) {
        if stopping.load(Ordering::SeqCst) || !sleep_until(deadline, poll_interval) {
            return false;
        }
    }
    true
}

fn is_legacy_kernel_process(
    pid: u32,
    timeouts: LegacyCleanupTimeouts,
    remaining: Duration,
    stopping: &AtomicBool,
) -> bool {
    #[cfg(windows)]
    {
        let _ = timeouts;
        let probe = win_cmdline::native::NativeProbe::open(pid);
        return win_cmdline::verify_legacy_kernel(
            pid,
            std::process::id(),
            remaining,
            stopping,
            |_| probe.check_image(),
            |_| probe.read_command_line(),
            run_powershell_probe,
        );
    }
    #[cfg(not(windows))]
    {
        let budget = timeouts.cmdline_probe.min(remaining);
        if budget.is_zero() || stopping.load(Ordering::SeqCst) {
            return false;
        }
        let pid_arg = pid.to_string();
        run_with_timeout("ps", &["-p", &pid_arg, "-o", "command="], budget)
            .map(|command| is_legacy_kernel_command(&command))
            .unwrap_or(false)
    }
}

#[cfg(windows)]
fn run_powershell_probe(pid: u32, timeout: Duration) -> Option<String> {
    let script = win_cmdline::powershell_command(pid);
    run_with_timeout(
        "powershell.exe",
        &["-NoProfile", "-NonInteractive", "-Command", &script],
        timeout,
    )
}

fn is_legacy_kernel_command(command: &str) -> bool {
    command.contains("--daemon") || contains_kernel_entry_path(command)
}

fn contains_kernel_entry_path(command: &str) -> bool {
    let bytes = command.as_bytes();
    for (index, window) in bytes.windows(7).enumerate() {
        if !window[..6].eq_ignore_ascii_case(b"kernel") || !matches!(window[6], b'/' | b'\\') {
            continue;
        }
        let rest = &bytes[index + 7..];
        for suffix in [b"index.js".as_slice(), b"index.mjs", b"index.ts"] {
            if rest.len() >= suffix.len() && rest[..suffix.len()].eq_ignore_ascii_case(suffix) {
                return true;
            }
        }
    }
    false
}

#[cfg(test)]
mod tests;
