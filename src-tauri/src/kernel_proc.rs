mod child;
mod guardian;
mod spawn;
mod stdio;
mod support;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

pub use guardian::{EventSink, KernelEvent, KERNEL_ERROR_EVENT, KERNEL_RESTARTED_EVENT};
pub use support::{
    generate_master_token, loopback_http_agent, resolve_kernel_entry, KernelBootConfig,
    KernelError, KernelErrorCode, KernelInfo, RestoredFromBackup, LOCK_RETRY_BACKOFF_MAX,
    LOCK_RETRY_BACKOFF_MIN, LOCK_RETRY_DEADLINE, READY_TIMEOUT, SHUTDOWN_RPC_TIMEOUT,
    TERMINATE_GRACE,
};

use child::{stop_slot, ChildSlot};
use guardian::{supervise_with, BootFailure, SupervisorDeps};
use spawn::SpawnError;

const ABORTED_READY_STOP_BUDGET: Duration = Duration::from_secs(10);
const LIVE_RECHECK_INTERVAL: Duration = Duration::from_millis(50);

struct BootState {
    started: bool,
    result: Option<Result<KernelInfo, KernelError>>,
    slot: Option<Arc<ChildSlot>>,
}

impl BootState {
    // A published `Ok` whose child already exited (outside quit) is stale: treat it as pending so
    // `host_get_kernel_info` waits for the guardian's next ready or terminal error.
    fn live_result(&self, stopping: bool) -> Option<&Result<KernelInfo, KernelError>> {
        match &self.result {
            Some(Ok(_)) if !stopping && self.slot.as_ref().is_none_or(|slot| slot.has_exited()) => {
                None
            }
            other => other.as_ref(),
        }
    }
}

#[derive(Default)]
struct BootCache {
    legacy_cleaned: bool,
    node_path: Option<String>,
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
        self.manager.publish_terminal(
            KernelError::new(
                KernelErrorCode::KernelCrashLoop,
                "Kernel supervisor terminated unexpectedly",
            ),
            true,
        );
    }
}

pub struct KernelManager {
    state: Mutex<BootState>,
    ready_cv: Condvar,
    stopping: Arc<AtomicBool>,
    boot_thread: Mutex<Option<std::thread::ThreadId>>,
    event_sink: OnceLock<EventSink>,
    boot_cache: Mutex<BootCache>,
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
            event_sink: OnceLock::new(),
            boot_cache: Mutex::new(BootCache::default()),
        }
    }

    // Installs the host event sink (`host://kernel-restarted` / `host://kernel-error`). First wins.
    pub fn set_event_sink(&self, sink: EventSink) {
        let _ = self.event_sink.set(sink);
    }

    pub(crate) fn emit(&self, event: KernelEvent) {
        if let Some(sink) = self.event_sink.get() {
            sink(event);
        }
    }

    pub fn start_boot(self: &Arc<Self>, config: KernelBootConfig) {
        if !self.mark_started() {
            return;
        }
        self.spawn_boot_thread(config);
    }

    // User-triggered recovery after a terminal boot error (e.g. `kernel_locked` right after an
    // upgrade relaunch). Returns the live info if already ready, joins an in-flight boot, refuses
    // while quitting, and otherwise clears the terminal error and re-runs boot + supervision.
    pub fn retry_boot(
        self: &Arc<Self>,
        config: KernelBootConfig,
    ) -> Result<KernelInfo, KernelError> {
        if self.is_stopping() {
            return Err(KernelError::internal("Shell is quitting"));
        }
        if let Some(Ok(info)) = self.cached_result() {
            return Ok(info);
        }
        if self.begin_retry() {
            self.spawn_boot_thread(config);
        }
        self.kernel_info()
    }

    // Starts a fresh boot thread only from a terminal error or a never-started manager. `BootCache`
    // (`legacy_cleaned`, `node_path`) is intentionally reused: both already succeeded before any
    // lock error, and a failed Node probe is never cached so `node_not_found` still re-probes.
    fn begin_retry(&self) -> bool {
        let mut state = self.lock_state();
        if self.is_stopping() {
            return false;
        }
        if matches!(state.live_result(self.is_stopping()), Some(Ok(_))) {
            return false;
        }
        if state.started && state.result.is_none() {
            return false;
        }
        state.started = true;
        state.result = None;
        true
    }

    fn spawn_boot_thread(self: &Arc<Self>, config: KernelBootConfig) {
        let manager = Arc::clone(self);
        // Legacy cleanup, Node discovery, lock retries, and guardian backoff block; keep them off
        // the UI thread.
        let _ = std::thread::Builder::new()
            .name("kernel-boot".into())
            .spawn(move || {
                *manager
                    .boot_thread
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner()) =
                    Some(std::thread::current().id());
                let mut finish = BootFinishGuard {
                    manager: &manager,
                    completed: false,
                };
                match manager.boot_once(&config) {
                    Ok((info, slot)) => {
                        manager.publish_ready(info);
                        let deps = SupervisorDeps {
                            boot: &|| manager.boot_once(&config),
                            sleep: &|duration| manager.sleep_unless_stopping(duration),
                            now: &Instant::now,
                        };
                        supervise_with(&manager, &config, slot, &deps);
                    }
                    Err(failure) => manager.publish_terminal(failure.into_error(), false),
                }
                finish.completed = true;
            });
    }

    #[cfg(all(test, unix))]
    pub(crate) fn boot_thread_id(&self) -> Option<std::thread::ThreadId> {
        *self
            .boot_thread
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    // Boots a single generation without supervising it (unit tests and simple callers).
    pub fn boot_blocking(&self, config: &KernelBootConfig) -> Result<KernelInfo, KernelError> {
        if !self.mark_started() {
            return self.kernel_info();
        }
        match self.boot_once(config) {
            Ok((info, _slot)) => {
                self.publish_ready(info.clone());
                Ok(info)
            }
            Err(failure) => {
                let error = failure.into_error();
                self.publish_terminal(error.clone(), false);
                Err(error)
            }
        }
    }

    pub fn kernel_info(&self) -> Result<KernelInfo, KernelError> {
        let mut state = self.lock_state();
        if !state.started {
            return Err(KernelError::internal("Kernel boot has not started"));
        }
        loop {
            if let Some(result) = state.live_result(self.is_stopping()) {
                return result.clone();
            }
            if self.is_stopping() {
                return Err(KernelError::internal(
                    "Shell is quitting before the kernel became ready",
                ));
            }
            let (next, _) = self
                .ready_cv
                .wait_timeout(state, LIVE_RECHECK_INTERVAL)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state = next;
        }
    }

    // Non-blocking accessors: callers on hot paths (clipboard paste, steady-state info queries)
    // never wait on boot.
    pub fn cached_result(&self) -> Option<Result<KernelInfo, KernelError>> {
        self.lock_state().live_result(self.is_stopping()).cloned()
    }

    pub fn ready_info(&self) -> Option<KernelInfo> {
        self.cached_result().and_then(Result::ok)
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

    // Drops the dead generation before backoff so `kernel_pid()` and `cached_result()` never
    // expose a crashed kernel while the guardian restarts it.
    fn clear_exited_slot(&self, slot: &Arc<ChildSlot>) {
        let mut state = self.lock_state();
        if state
            .slot
            .as_ref()
            .is_some_and(|current| Arc::ptr_eq(current, slot))
        {
            state.slot = None;
        }
        if matches!(state.result, Some(Ok(_))) {
            state.result = None;
        }
        self.ready_cv.notify_all();
    }

    fn publish_ready(&self, info: KernelInfo) {
        let mut state = self.lock_state();
        state.result = Some(Ok(info));
        self.ready_cv.notify_all();
    }

    // Publishes a terminal error and wakes waiters before emitting outside the lock. Initial-boot
    // errors skip emitting because the renderer receives them from `host_get_kernel_info`.
    fn publish_terminal(&self, error: KernelError, emit_event: bool) {
        {
            let mut state = self.lock_state();
            state.result = Some(Err(error.clone()));
            self.ready_cv.notify_all();
        }
        if emit_event && !self.is_stopping() {
            self.emit(KernelEvent::Error(error));
        }
    }

    fn boot_once(
        &self,
        config: &KernelBootConfig,
    ) -> Result<(KernelInfo, Arc<ChildSlot>), BootFailure> {
        if self.is_stopping() {
            return Err(BootFailure::Stopping(KernelError::internal(
                "Shell is quitting",
            )));
        }
        // Fail before legacy cleanup and Node discovery so a broken install neither stops a working
        // legacy daemon nor reports a misleading `node_not_found`.
        let kernel_entry = config
            .kernel_entry
            .as_deref()
            .map_err(|error| BootFailure::FailClosed(error.clone()))?;
        self.ensure_legacy_cleaned(config);
        if self.is_stopping() {
            return Err(BootFailure::Stopping(KernelError::internal(
                "Shell is quitting",
            )));
        }
        let node_path = self
            .resolve_node_path(config)
            .map_err(BootFailure::FailClosed)?;
        let token = generate_master_token().map_err(BootFailure::FailClosed)?;
        let lock_deadline = Instant::now() + config.lock_deadline;
        let mut lock_backoff = LOCK_RETRY_BACKOFF_MIN;
        loop {
            if self.is_stopping() {
                return Err(BootFailure::Stopping(KernelError::internal(
                    "Shell is quitting",
                )));
            }
            match self.spawn_kernel(config, kernel_entry, &node_path, &token) {
                Ok((info, slot)) => {
                    if self.is_stopping() {
                        self.discard_slot(&slot);
                        stop_slot(&slot, Instant::now() + ABORTED_READY_STOP_BUDGET);
                        return Err(BootFailure::Stopping(KernelError::internal(
                            "Shell quit during kernel startup",
                        )));
                    }
                    return Ok((info, slot));
                }
                Err(SpawnError { error, .. }) if error.code == KernelErrorCode::KernelLocked => {
                    self.wait_out_kernel_lock(error, lock_deadline, &mut lock_backoff)?;
                }
                Err(SpawnError { error, fail_closed }) => {
                    return Err(match (self.is_stopping(), fail_closed) {
                        (true, _) => BootFailure::Stopping(error),
                        (false, true) => BootFailure::FailClosed(error),
                        (false, false) => BootFailure::Crash(error),
                    });
                }
            }
        }
    }

    // A quitting predecessor can hold `kernel.lock` for up to `QUIT_BUDGET`, so keep retrying until
    // `lock_deadline` (not a fixed attempt count), backing off 100ms -> 500ms and waking on `stop()`.
    fn wait_out_kernel_lock(
        &self,
        error: KernelError,
        lock_deadline: Instant,
        backoff: &mut Duration,
    ) -> Result<(), BootFailure> {
        let remaining = lock_deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(BootFailure::FailClosed(error));
        }
        if !self.sleep_unless_stopping((*backoff).min(remaining)) {
            return Err(BootFailure::Stopping(KernelError::internal(
                "Shell is quitting",
            )));
        }
        *backoff = (*backoff * 2).min(LOCK_RETRY_BACKOFF_MAX);
        Ok(())
    }
}

#[cfg(all(test, unix))]
mod boot_tests;
#[cfg(test)]
mod guardian_tests;
#[cfg(test)]
mod tests;
