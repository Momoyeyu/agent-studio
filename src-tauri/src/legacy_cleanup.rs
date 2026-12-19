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
        let registration_mtime = std::fs::metadata(&file_path)
            .and_then(|meta| meta.modified())
            .ok();
        if is_legacy_kernel_process(pid, timeouts, remaining, stopping, registration_mtime)
            && pid_is_alive(pid)
        {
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

// Identity check before signaling (G4: PID alive + exe is node + start time consistent with the
// registration, ambiguity fails closed). Windows pins a single process handle across its 3-layer
// image/cmdline check; Unix verifies `ps` exe name and elapsed time before the command line.
fn is_legacy_kernel_process(
    pid: u32,
    timeouts: LegacyCleanupTimeouts,
    remaining: Duration,
    stopping: &AtomicBool,
    registration_mtime: Option<std::time::SystemTime>,
) -> bool {
    #[cfg(windows)]
    {
        let _ = (timeouts, registration_mtime);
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
        let Some(mtime) =
            registration_mtime.filter(|_| !budget.is_zero() && !stopping.load(Ordering::SeqCst))
        else {
            return false;
        };
        let pid_arg = pid.to_string();
        // `comm=` must be the last column: BSD `ps` truncates non-final columns to 16 chars.
        let identity = run_with_timeout(
            "ps",
            &["-p", &pid_arg, "-o", "etime=", "-o", "comm="],
            budget,
        );
        let Some((elapsed, comm)) = identity.as_deref().and_then(parse_ps_etime_comm) else {
            return false;
        };
        if !exe_basename_is_node(comm)
            || started_after_registration(elapsed, std::time::SystemTime::now(), mtime)
                != Some(false)
        {
            return false;
        }
        run_with_timeout("ps", &["-p", &pid_arg, "-o", "command="], budget)
            .map(|command| is_legacy_kernel_command(&command))
            .unwrap_or(false)
    }
}

#[cfg(any(not(windows), test))]
const START_TIME_TOLERANCE: Duration = Duration::from_secs(2);

#[cfg(any(not(windows), test))]
fn parse_ps_etime_comm(output: &str) -> Option<(Duration, &str)> {
    let line = output.lines().find(|line| !line.trim().is_empty())?.trim();
    let (etime, comm) = line.split_once(char::is_whitespace)?;
    let comm = comm.trim();
    if comm.is_empty() {
        return None;
    }
    Some((parse_ps_etime(etime)?, comm))
}

// Parses `ps -o etime=` (`[[dd-]hh:]mm:ss`); rejects signs, blanks, and out-of-range fields.
#[cfg(any(not(windows), test))]
fn parse_ps_etime(raw: &str) -> Option<Duration> {
    let parse_digits = |part: &str| {
        (!part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
            .then(|| part.parse::<u64>().ok())
            .flatten()
    };
    let (days, clock) = match raw.split_once('-') {
        Some((days, clock)) => (parse_digits(days)?, clock),
        None => (0, raw),
    };
    let parts: Vec<&str> = clock.split(':').collect();
    let (hours, minutes, seconds) = match parts.as_slice() {
        [minutes, seconds] => (0, parse_digits(minutes)?, parse_digits(seconds)?),
        [hours, minutes, seconds] => (
            parse_digits(hours)?,
            parse_digits(minutes)?,
            parse_digits(seconds)?,
        ),
        _ => return None,
    };
    if minutes >= 60 || seconds >= 60 {
        return None;
    }
    let total = days
        .checked_mul(86_400)?
        .checked_add(hours.checked_mul(3_600)?)?
        .checked_add(minutes * 60 + seconds)?;
    Some(Duration::from_secs(total))
}

#[cfg(any(not(windows), test))]
fn exe_basename_is_node(comm: &str) -> bool {
    let name = comm.trim().rsplit(['/', '\\']).next().unwrap_or_default();
    name == "node" || name.eq_ignore_ascii_case("node.exe")
}

// A genuine legacy daemon wrote `kernel-daemon.json` after it started; a process that started
// more than the tolerance after the last write is a recycled PID.
#[cfg(any(not(windows), test))]
fn started_after_registration(
    elapsed: Duration,
    now: std::time::SystemTime,
    registration_mtime: std::time::SystemTime,
) -> Option<bool> {
    let started_at = now.checked_sub(elapsed)?;
    Some(match started_at.duration_since(registration_mtime) {
        Ok(delta) => delta > START_TIME_TOLERANCE,
        Err(_) => false,
    })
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
