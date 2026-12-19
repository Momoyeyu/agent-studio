use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, ExitStatus};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use crate::process_util::send_sigterm;

use super::support::{loopback_http_agent, KernelInfo, LOCKED_LINE_TYPE, READY_LINE_TYPE};
use super::{SHUTDOWN_RPC_TIMEOUT, TERMINATE_GRACE};

const MONITOR_POLL: Duration = Duration::from_millis(25);
const CLEANUP_KILL_BUDGET: Duration = Duration::from_secs(1);

#[derive(Debug, PartialEq, Eq)]
pub(super) enum KernelLine {
    Ready { url: String, token_matches: bool },
    Locked,
    Forward(String),
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum ReadyOutcome {
    Ready(String),
    Locked,
}

pub(super) fn parse_kernel_line(raw: &str, expected_token: &str) -> Option<KernelLine> {
    let line = raw.trim();
    if line.is_empty() {
        return None;
    }
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(line) {
        let kind = value.get("type").and_then(serde_json::Value::as_str);
        if kind == Some(READY_LINE_TYPE) {
            if let Some(url) = value
                .get("url")
                .and_then(serde_json::Value::as_str)
                .filter(|url| !url.is_empty())
            {
                let token_matches = value
                    .get("token")
                    .and_then(serde_json::Value::as_str)
                    .is_none_or(|token| token == expected_token);
                return Some(KernelLine::Ready {
                    url: url.to_string(),
                    token_matches,
                });
            }
        }
        if kind == Some(LOCKED_LINE_TYPE) {
            return Some(KernelLine::Locked);
        }
    }
    Some(KernelLine::Forward(line.to_string()))
}

pub(super) struct ChildSlot {
    pub pid: u32,
    child: Mutex<Child>,
    stdin: Mutex<Option<ChildStdin>>,
    ready_info: Mutex<Option<KernelInfo>>,
    exit_status: Mutex<Option<ExitStatus>>,
    exited_cv: Condvar,
}

impl ChildSlot {
    pub fn new(child: Child, stdin: Option<ChildStdin>) -> Arc<Self> {
        Arc::new(Self {
            pid: child.id(),
            child: Mutex::new(child),
            stdin: Mutex::new(stdin),
            ready_info: Mutex::new(None),
            exit_status: Mutex::new(None),
            exited_cv: Condvar::new(),
        })
    }

    pub fn mark_ready(&self, info: KernelInfo) {
        *self
            .ready_info
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(info);
    }

    pub fn ready_info(&self) -> Option<KernelInfo> {
        self.ready_info
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    pub fn has_exited(&self) -> bool {
        self.exit_status
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .is_some()
    }

    pub fn exit_code(&self) -> Option<i32> {
        self.exit_status
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .and_then(|status| status.code())
    }

    // Returns true while the child is still running; reaping here always wakes `wait_for_exit`.
    fn is_running_or_record(&self, child: &mut Child) -> bool {
        match child.try_wait() {
            Ok(Some(status)) => {
                self.record_exit(status);
                false
            }
            Ok(None) => true,
            Err(_) => false,
        }
    }

    pub fn wait_for_exit(&self, timeout: Duration) -> Option<ExitStatus> {
        let deadline = Instant::now() + timeout;
        let mut guard = self
            .exit_status
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        while guard.is_none() {
            let now = Instant::now();
            if now >= deadline {
                return None;
            }
            let (next, _) = self
                .exited_cv
                .wait_timeout(guard, deadline - now)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard = next;
        }
        *guard
    }

    pub fn close_stdin(&self) {
        if let Ok(mut stdin) = self.stdin.lock() {
            stdin.take();
        }
    }

    pub fn signal_sigterm_if_alive(&self) {
        if let Ok(mut child) = self.child.lock() {
            if self.is_running_or_record(&mut child) {
                send_sigterm(self.pid);
            }
        }
    }

    // Only ever kills through the owned `Child` handle (std refuses once reaped), so a recycled
    // PID can never be signaled. Windows runs `taskkill /T` while the kernel is still alive.
    pub fn force_kill(&self, deadline: Instant) {
        if let Ok(mut child) = self.child.lock() {
            #[cfg(windows)]
            if self.is_running_or_record(&mut child) {
                let budget = deadline
                    .saturating_duration_since(Instant::now())
                    .min(crate::node_runtime::TASKKILL_TIMEOUT);
                if !budget.is_zero() {
                    crate::node_runtime::kill_process_tree_windows_with_timeout(self.pid, budget);
                }
            }
            let _ = child.kill();
        }
        let wait = deadline
            .saturating_duration_since(Instant::now())
            .min(CLEANUP_KILL_BUDGET);
        if !wait.is_zero() {
            let _ = self.wait_for_exit(wait);
        }
    }

    pub fn cleanup_after_failed_start(&self) {
        self.close_stdin();
        self.force_kill(Instant::now() + CLEANUP_KILL_BUDGET);
    }

    fn record_exit(&self, status: ExitStatus) {
        let mut guard = self
            .exit_status
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        *guard = Some(status);
        self.exited_cv.notify_all();
    }
}

// Graceful stop within `deadline`: ready kernels get `/rpc/shutdown` -> stdin EOF (+ POSIX SIGTERM)
// -> recomputed grace wait -> exact-PID kill; pre-ready kernels are killed directly because their
// stdin/SIGTERM handlers are not installed yet.
pub(super) fn stop_slot(slot: &ChildSlot, deadline: Instant) {
    if slot.has_exited() {
        return;
    }
    let Some(info) = slot.ready_info() else {
        slot.close_stdin();
        slot.force_kill(deadline);
        return;
    };
    let plan = plan_stop_budget(
        deadline.saturating_duration_since(Instant::now()),
        cfg!(windows),
    );
    if !plan.rpc_timeout.is_zero() {
        post_shutdown(&info.url, &info.token, plan.rpc_timeout);
    }
    slot.close_stdin();
    if !cfg!(windows) {
        slot.signal_sigterm_if_alive();
    }
    let grace_wait = TERMINATE_GRACE.min(
        deadline
            .saturating_duration_since(Instant::now())
            .saturating_sub(plan.kill_reserve),
    );
    if slot.wait_for_exit(grace_wait).is_none() && !slot.has_exited() {
        slot.force_kill(deadline);
    }
}

pub(super) fn spawn_monitor(slot: &Arc<ChildSlot>, stopping: &Arc<AtomicBool>) {
    let slot = Arc::clone(slot);
    let stopping = Arc::clone(stopping);
    std::thread::spawn(move || loop {
        if slot.has_exited() {
            return;
        }
        let polled = match slot.child.lock() {
            Ok(mut child) => child.try_wait(),
            Err(_) => return,
        };
        match polled {
            Ok(Some(status)) => {
                let code = status.code();
                slot.record_exit(status);
                if !stopping.load(Ordering::SeqCst) {
                    eprintln!("[kernel] unexpected exit (code {})", format_exit_code(code));
                }
                return;
            }
            Ok(None) => std::thread::sleep(MONITOR_POLL),
            Err(_) => return,
        }
    });
}

pub(super) fn format_exit_code(code: Option<i32>) -> String {
    code.map(|value| value.to_string())
        .unwrap_or_else(|| "null".to_string())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct StopPlan {
    pub rpc_timeout: Duration,
    pub kill_reserve: Duration,
}

// Sizes the shutdown RPC so the kernel keeps up to `TERMINATE_GRACE` (its self-exit is 8.5s)
// plus a kill reserve inside `remaining`; the actual grace wait is recomputed after the RPC.
pub(super) fn plan_stop_budget(remaining: Duration, is_windows: bool) -> StopPlan {
    let kill_reserve = if is_windows {
        Duration::from_millis(1500)
    } else {
        Duration::from_millis(300)
    };
    let grace_floor = TERMINATE_GRACE.min(remaining.saturating_sub(kill_reserve));
    let rpc_timeout =
        SHUTDOWN_RPC_TIMEOUT.min(remaining.saturating_sub(kill_reserve + grace_floor));
    StopPlan {
        rpc_timeout,
        kill_reserve,
    }
}

pub(super) fn post_shutdown(url: &str, token: &str, timeout: Duration) {
    let endpoint = format!("{}/rpc/shutdown", url.trim_end_matches('/'));
    let agent = loopback_http_agent(timeout);
    let _ = agent
        .post(&endpoint)
        .header("content-type", "application/json")
        .header("authorization", &format!("Bearer {token}"))
        .send("{}");
}

fn forward_stdout(text: &str) {
    let mut stdout = std::io::stdout().lock();
    let _ = stdout.write_all(text.as_bytes());
    let _ = stdout.flush();
}

pub(super) fn read_kernel_stdout(
    stdout: impl Read,
    expected_token: &str,
    sender: &mpsc::Sender<ReadyOutcome>,
) {
    let mut reader = BufReader::new(stdout);
    let mut buffer = Vec::new();
    let mut announced = false;
    loop {
        buffer.clear();
        match reader.read_until(b'\n', &mut buffer) {
            Ok(0) | Err(_) => break,
            Ok(_) => {
                let text = String::from_utf8_lossy(&buffer);
                if announced {
                    forward_stdout(&text);
                    continue;
                }
                match parse_kernel_line(&text, expected_token) {
                    None => {}
                    Some(KernelLine::Forward(line)) => forward_stdout(&format!("{line}\n")),
                    Some(KernelLine::Ready { url, token_matches }) => {
                        if !token_matches {
                            eprintln!(
                                "[kernel] ready line token mismatch; using shell-injected master token"
                            );
                        }
                        announced = true;
                        let _ = sender.send(ReadyOutcome::Ready(url));
                    }
                    Some(KernelLine::Locked) => {
                        announced = true;
                        let _ = sender.send(ReadyOutcome::Locked);
                    }
                }
            }
        }
    }
}

pub(super) fn drain_kernel_stderr(stderr: impl Read) {
    let mut reader = BufReader::new(stderr);
    let mut buffer = Vec::new();
    while let Ok(read) = reader.read_until(b'\n', &mut buffer) {
        if read == 0 {
            break;
        }
        let trimmed = String::from_utf8_lossy(&buffer).trim().to_string();
        if !trimmed.is_empty() {
            eprintln!("[kernel] {trimmed}");
        }
        buffer.clear();
    }
}
