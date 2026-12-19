mod child;
mod support;

use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

pub use support::{
    generate_master_token, loopback_http_agent, resolve_kernel_entry, KernelBootConfig,
    KernelError, KernelErrorCode, KernelInfo, LOCK_MAX_ATTEMPTS, LOCK_RETRY_BACKOFF_MAX,
    LOCK_RETRY_DEADLINE, READY_TIMEOUT, SHUTDOWN_RPC_TIMEOUT, TERMINATE_GRACE,
};

use child::{
    drain_kernel_stderr, format_exit_code, read_kernel_stdout, spawn_monitor, stop_slot, ChildSlot,
    ReadyOutcome,
};
use support::LOCKED_LINE_TYPE;

use crate::env_sanitize::build_kernel_env;
use crate::legacy_cleanup::cleanup_legacy_kernel_daemon;
use crate::node_runtime::find_node24;

const READY_TIMEOUT_MESSAGE: &str = "Timed out waiting for local kernel to start";
const EXIT_GRACE_AFTER_DEATH: Duration = Duration::from_millis(200);
const WAIT_POLL: Duration = Duration::from_millis(25);

struct BootState {
    started: bool,
    result: Option<Result<KernelInfo, KernelError>>,
    slot: Option<Arc<ChildSlot>>,
}

struct BootFinishGuard<'a> {
    manager: &'a KernelManager,
    completed: bool,
}

impl Drop for BootFinishGuard<'_> {
    fn drop(&mut self) {
        if self.completed {
            return;
        }
        let mut state = self.manager.lock_state();
        if state.result.is_none() {
            state.result = Some(Err(KernelError::internal(
                "Kernel boot task terminated unexpectedly",
            )));
        }
        self.manager.ready_cv.notify_all();
    }
}

pub struct KernelManager {
    state: Mutex<BootState>,
    ready_cv: Condvar,
    stopping: Arc<AtomicBool>,
    boot_thread: Mutex<Option<std::thread::ThreadId>>,
}

impl Default for KernelManager {
    fn default() -> Self {
        Self::new()
    }
}

impl KernelManager {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(BootState {
                started: false,
                result: None,
                slot: None,
            }),
            ready_cv: Condvar::new(),
            stopping: Arc::new(AtomicBool::new(false)),
            boot_thread: Mutex::new(None),
        }
    }

    pub fn start_boot(self: &Arc<Self>, config: KernelBootConfig) {
        if !self.mark_started() {
            return;
        }
        let manager = Arc::clone(self);
        // Legacy cleanup, Node discovery, and lock retries block; keep them off the UI thread.
        let _ = std::thread::Builder::new()
            .name("kernel-boot".into())
            .spawn(move || manager.run_boot(&config));
    }

    #[cfg(test)]
    pub(crate) fn boot_thread_id(&self) -> Option<std::thread::ThreadId> {
        *self
            .boot_thread
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn boot_blocking(&self, config: &KernelBootConfig) -> Result<KernelInfo, KernelError> {
        if !self.mark_started() {
            return self.kernel_info();
        }
        self.run_boot(config);
        self.kernel_info()
    }

    pub fn kernel_info(&self) -> Result<KernelInfo, KernelError> {
        let mut state = self.lock_state();
        if !state.started {
            return Err(KernelError::internal("Kernel boot has not started"));
        }
        while state.result.is_none() {
            if self.is_stopping() {
                return Err(KernelError::internal(
                    "Shell is quitting before the kernel became ready",
                ));
            }
            state = self
                .ready_cv
                .wait(state)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
        }
        state
            .result
            .clone()
            .unwrap_or_else(|| Err(KernelError::internal("Local kernel failed to start")))
    }

    // Non-blocking accessors: callers on hot paths (clipboard paste, steady-state info queries)
    // never wait on boot.
    pub fn cached_result(&self) -> Option<Result<KernelInfo, KernelError>> {
        self.lock_state().result.clone()
    }

    pub fn ready_info(&self) -> Option<KernelInfo> {
        self.lock_state().result.clone().and_then(Result::ok)
    }

    pub fn kernel_pid(&self) -> Option<u32> {
        self.lock_state().slot.as_ref().map(|slot| slot.pid)
    }

    pub fn is_stopping(&self) -> bool {
        self.stopping.load(Ordering::SeqCst)
    }

    pub fn stop(&self, deadline: Instant) {
        let slot = {
            let mut state = self.lock_state();
            self.stopping.store(true, Ordering::SeqCst);
            self.ready_cv.notify_all();
            state.slot.take()
        };
        if let Some(slot) = slot {
            stop_slot(&slot, deadline);
        }
    }

    fn mark_started(&self) -> bool {
        let mut state = self.lock_state();
        if state.started {
            return false;
        }
        state.started = true;
        true
    }

    fn lock_state(&self) -> std::sync::MutexGuard<'_, BootState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn run_boot(&self, config: &KernelBootConfig) {
        *self
            .boot_thread
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(std::thread::current().id());
        let mut finish = BootFinishGuard {
            manager: self,
            completed: false,
        };
        let result = self.boot_inner(config);
        let aborted_after_ready = result.is_ok() && self.is_stopping();
        if aborted_after_ready {
            let slot = self.lock_state().slot.take();
            if let Some(slot) = slot {
                stop_slot(&slot, Instant::now() + Duration::from_secs(10));
            }
        }
        let mut state = self.lock_state();
        state.result = Some(if aborted_after_ready {
            Err(KernelError::internal("Shell quit during kernel startup"))
        } else {
            result
        });
        finish.completed = true;
        self.ready_cv.notify_all();
    }

    fn boot_inner(&self, config: &KernelBootConfig) -> Result<KernelInfo, KernelError> {
        if self.is_stopping() {
            return Err(KernelError::internal("Shell is quitting"));
        }
        // Fail before legacy cleanup and Node discovery so a broken install neither stops a working
        // legacy daemon nor reports a misleading `node_not_found`.
        let kernel_entry = config.kernel_entry.as_deref().map_err(Clone::clone)?;
        let cleanup_agent = loopback_http_agent(config.legacy_timeouts.rpc);
        cleanup_legacy_kernel_daemon(
            &config.db_path,
            &cleanup_agent,
            config.legacy_timeouts,
            &self.stopping,
        );
        if self.is_stopping() {
            return Err(KernelError::internal("Shell is quitting"));
        }
        let node_path = find_node24(config.resource_dir.as_deref())
            .map_err(|message| KernelError::new(KernelErrorCode::NodeNotFound, message))?;
        let token = generate_master_token()?;
        let lock_deadline = Instant::now() + config.lock_deadline;
        for attempt in 0..LOCK_MAX_ATTEMPTS {
            if self.is_stopping() {
                return Err(KernelError::internal("Shell is quitting"));
            }
            match self.spawn_kernel(config, kernel_entry, &node_path, &token) {
                Ok(url) => return Ok(KernelInfo { url, token }),
                Err(error) if error.code == KernelErrorCode::KernelLocked => {
                    let remaining = lock_deadline.saturating_duration_since(Instant::now());
                    if attempt + 1 >= LOCK_MAX_ATTEMPTS || remaining.is_zero() {
                        return Err(error);
                    }
                    std::thread::sleep(LOCK_RETRY_BACKOFF_MAX.min(remaining));
                }
                Err(error) => return Err(error),
            }
        }
        Err(KernelError::new(
            KernelErrorCode::KernelLocked,
            LOCKED_LINE_TYPE,
        ))
    }

    fn spawn_kernel(
        &self,
        config: &KernelBootConfig,
        kernel_entry: &Path,
        node_path: &str,
        token: &str,
    ) -> Result<String, KernelError> {
        let env = build_kernel_env(
            &config.base_env,
            token,
            &config.db_path.to_string_lossy(),
            config
                .studio_home
                .as_deref()
                .map(|home| home.to_string_lossy())
                .as_deref(),
        );
        let mut command = Command::new(node_path);
        command
            .arg(kernel_entry)
            .env_clear()
            .envs(env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = command.spawn().map_err(|error| {
            KernelError::new(
                KernelErrorCode::SpawnFailed,
                format!("Failed to spawn local kernel: {error}"),
            )
        })?;
        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let slot = ChildSlot::new(child, stdin);
        self.lock_state().slot = Some(Arc::clone(&slot));
        spawn_monitor(&slot, &self.stopping);
        let (sender, receiver) = mpsc::channel();
        if let Some(stdout) = stdout {
            let expected_token = token.to_string();
            std::thread::spawn(move || read_kernel_stdout(stdout, &expected_token, &sender));
        }
        if let Some(stderr) = stderr {
            std::thread::spawn(move || drain_kernel_stderr(stderr));
        }
        match self.wait_ready(&slot, &receiver, config.ready_timeout) {
            Ok(url) => {
                slot.mark_ready(KernelInfo {
                    url: url.clone(),
                    token: token.to_string(),
                });
                Ok(url)
            }
            Err(error) => {
                self.discard_slot(&slot);
                slot.cleanup_after_failed_start();
                Err(error)
            }
        }
    }

    fn wait_ready(
        &self,
        slot: &Arc<ChildSlot>,
        receiver: &mpsc::Receiver<ReadyOutcome>,
        timeout: Duration,
    ) -> Result<String, KernelError> {
        let deadline = Instant::now() + timeout;
        loop {
            if self.is_stopping() {
                return Err(KernelError::internal("Shell is quitting"));
            }
            if slot.has_exited() {
                // Give the stdout reader a brief moment to deliver a final ready/locked line.
                return match receiver.recv_timeout(EXIT_GRACE_AFTER_DEATH) {
                    Ok(ReadyOutcome::Ready(url)) => Ok(url),
                    Ok(ReadyOutcome::Locked) => Err(locked_error()),
                    _ => Err(exited_error(slot.exit_code())),
                };
            }
            let now = Instant::now();
            if now >= deadline {
                return match receiver.try_recv() {
                    Ok(ReadyOutcome::Ready(url)) => Ok(url),
                    Ok(ReadyOutcome::Locked) => Err(locked_error()),
                    _ => Err(KernelError::new(
                        KernelErrorCode::ReadyTimeout,
                        READY_TIMEOUT_MESSAGE,
                    )),
                };
            }
            match receiver.recv_timeout(WAIT_POLL.min(deadline - now)) {
                Ok(ReadyOutcome::Ready(url)) => return Ok(url),
                Ok(ReadyOutcome::Locked) => return Err(locked_error()),
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    let code = slot
                        .wait_for_exit(EXIT_GRACE_AFTER_DEATH)
                        .and_then(|status| status.code())
                        .or_else(|| slot.exit_code());
                    return Err(exited_error(code));
                }
            }
        }
    }

    fn discard_slot(&self, slot: &Arc<ChildSlot>) {
        let mut state = self.lock_state();
        if state
            .slot
            .as_ref()
            .is_some_and(|current| Arc::ptr_eq(current, slot))
        {
            state.slot = None;
        }
    }
}

fn locked_error() -> KernelError {
    KernelError::new(KernelErrorCode::KernelLocked, LOCKED_LINE_TYPE)
}

fn exited_error(code: Option<i32>) -> KernelError {
    KernelError::new(
        KernelErrorCode::SpawnFailed,
        format!(
            "Local kernel exited during startup (code {})",
            format_exit_code(code)
        ),
    )
}

#[cfg(test)]
mod tests;
