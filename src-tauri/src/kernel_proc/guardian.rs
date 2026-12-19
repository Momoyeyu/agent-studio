use std::collections::VecDeque;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use crate::legacy_cleanup::cleanup_legacy_kernel_daemon;
use crate::node_runtime::find_node24;
use crate::process_util::registration_dir;

use super::child::{format_exit_code, ChildSlot};
use super::support::{
    loopback_http_agent, KernelBootConfig, KernelError, KernelErrorCode, KernelInfo,
};
use super::{BootCache, KernelManager};

pub const KERNEL_ERROR_EVENT: &str = "host://kernel-error";
pub const KERNEL_RESTARTED_EVENT: &str = "host://kernel-restarted";

const CRASH_WINDOW: Duration = Duration::from_secs(60);
const RESTART_BACKOFFS: [Duration; 3] = [
    Duration::from_secs(1),
    Duration::from_secs(2),
    Duration::from_secs(4),
];
const EXIT_WAIT_POLL: Duration = Duration::from_millis(200);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KernelEvent {
    Restarted,
    Error(KernelError),
}

pub type EventSink = Arc<dyn Fn(KernelEvent) + Send + Sync>;

#[derive(Debug)]
pub(super) enum BootFailure {
    Stopping(KernelError),
    FailClosed(KernelError),
    Crash(KernelError),
}

impl BootFailure {
    pub(super) fn into_error(self) -> KernelError {
        match self {
            Self::Stopping(error) | Self::FailClosed(error) | Self::Crash(error) => error,
        }
    }
}

// Sliding 60s window allowing at most 3 automatic restarts with 1s -> 2s -> 4s backoff.
#[derive(Default)]
pub(super) struct CrashWindow {
    restarts: VecDeque<Instant>,
}

impl CrashWindow {
    pub(super) fn next_backoff(&mut self, now: Instant) -> Option<Duration> {
        while self
            .restarts
            .front()
            .is_some_and(|at| now.saturating_duration_since(*at) >= CRASH_WINDOW)
        {
            self.restarts.pop_front();
        }
        let backoff = *RESTART_BACKOFFS.get(self.restarts.len())?;
        self.restarts.push_back(now);
        Some(backoff)
    }
}

pub(super) fn crash_loop_message(db_path: &Path) -> String {
    let backups = registration_dir(db_path).join("backups");
    format!(
        "本地内核在 60 秒内反复异常退出，已停止自动重启以保护数据。数据库备份目录：{}。\
         请重启应用；若仍反复崩溃，请重装 0.7.12 回滚，并从该备份目录恢复数据。",
        backups.display()
    )
}

pub(super) struct SupervisorDeps<'a> {
    pub boot: &'a dyn Fn() -> Result<(KernelInfo, Arc<ChildSlot>), BootFailure>,
    pub sleep: &'a dyn Fn(Duration) -> bool,
    pub now: &'a dyn Fn() -> Instant,
}

// Watches a ready kernel generation and restarts it on abnormal exit until `stopping`, a
// fail-closed boot error, or the 60s crash-window breaker trips. Runs on the `kernel-boot` thread.
pub(super) fn supervise_with(
    manager: &KernelManager,
    config: &KernelBootConfig,
    mut slot: Arc<ChildSlot>,
    deps: &SupervisorDeps<'_>,
) {
    let mut window = CrashWindow::default();
    loop {
        while !slot.has_exited() {
            if manager.is_stopping() {
                return;
            }
            let _ = slot.wait_for_exit(EXIT_WAIT_POLL);
        }
        if manager.is_stopping() {
            return;
        }
        eprintln!(
            "[kernel] ready kernel exited unexpectedly (code {}); guardian evaluating restart",
            format_exit_code(slot.exit_code())
        );
        manager.clear_exited_slot(&slot);
        let Some(backoff) = window.next_backoff((deps.now)()) else {
            manager.publish_terminal(
                KernelError::new(
                    KernelErrorCode::KernelCrashLoop,
                    crash_loop_message(&config.db_path),
                ),
                true,
            );
            return;
        };
        eprintln!(
            "[kernel] restarting local kernel in {} ms",
            backoff.as_millis()
        );
        if !(deps.sleep)(backoff) {
            return;
        }
        match (deps.boot)() {
            Ok((info, next_slot)) => {
                if manager.is_stopping() {
                    return;
                }
                slot = next_slot;
                manager.publish_ready(info);
                manager.emit(KernelEvent::Restarted);
            }
            Err(BootFailure::Stopping(_)) => return,
            Err(BootFailure::FailClosed(error)) => {
                manager.publish_terminal(error, true);
                return;
            }
            Err(BootFailure::Crash(error)) => {
                eprintln!(
                    "[kernel] guardian restart failed ({}): {}",
                    error.code.as_str(),
                    error.message
                );
            }
        }
    }
}

impl KernelManager {
    fn lock_boot_cache(&self) -> std::sync::MutexGuard<'_, BootCache> {
        self.boot_cache
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    // Sleeps up to `duration`, waking immediately on `stop()`. Returns false if quitting.
    pub(super) fn sleep_unless_stopping(&self, duration: Duration) -> bool {
        let deadline = Instant::now() + duration;
        let mut state = self.lock_state();
        while !self.is_stopping() {
            let now = Instant::now();
            if now >= deadline {
                return true;
            }
            let (next, _) = self
                .ready_cv
                .wait_timeout(state, deadline - now)
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            state = next;
        }
        false
    }

    // Legacy cleanup and Node discovery run once per shell lifetime, not on every G3 restart.
    pub(super) fn ensure_legacy_cleaned(&self, config: &KernelBootConfig) {
        if self.lock_boot_cache().legacy_cleaned {
            return;
        }
        let cleanup_agent = loopback_http_agent(config.legacy_timeouts.rpc);
        cleanup_legacy_kernel_daemon(
            &config.db_path,
            &cleanup_agent,
            config.legacy_timeouts,
            &self.stopping,
        );
        self.lock_boot_cache().legacy_cleaned = true;
    }

    pub(super) fn resolve_node_path(
        &self,
        config: &KernelBootConfig,
    ) -> Result<String, KernelError> {
        if let Some(path) = self.lock_boot_cache().node_path.clone() {
            return Ok(path);
        }
        let path = find_node24(config.resource_dir.as_deref())
            .map_err(|message| KernelError::new(KernelErrorCode::NodeNotFound, message))?;
        self.lock_boot_cache().node_path = Some(path.clone());
        Ok(path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crash_window_backs_off_1s_2s_4s_then_trips_within_60s() {
        let t0 = Instant::now();
        let mut window = CrashWindow::default();
        assert_eq!(window.next_backoff(t0), Some(Duration::from_secs(1)));
        assert_eq!(
            window.next_backoff(t0 + Duration::from_secs(2)),
            Some(Duration::from_secs(2))
        );
        assert_eq!(
            window.next_backoff(t0 + Duration::from_secs(5)),
            Some(Duration::from_secs(4))
        );
        assert_eq!(window.next_backoff(t0 + Duration::from_secs(10)), None);
    }

    #[test]
    fn crash_window_slides_after_60s_without_instant_underflow() {
        let t0 = Instant::now();
        let mut window = CrashWindow::default();
        for offset in [0, 1, 2] {
            assert!(window
                .next_backoff(t0 + Duration::from_secs(offset))
                .is_some());
        }
        assert_eq!(window.next_backoff(t0 + Duration::from_secs(59)), None);
        // Exactly 60s after the first restart, that slot expires and backoff restarts at 1s only
        // once all three slots have aged out.
        assert_eq!(
            window.next_backoff(t0 + Duration::from_secs(60)),
            Some(Duration::from_secs(4))
        );
        let mut fresh = CrashWindow::default();
        for offset in [0, 1, 2] {
            assert!(fresh
                .next_backoff(t0 + Duration::from_secs(offset))
                .is_some());
        }
        assert_eq!(
            fresh.next_backoff(t0 + Duration::from_secs(63)),
            Some(Duration::from_secs(1))
        );
    }

    #[test]
    fn crash_loop_message_points_to_backups_dir_and_rollback() {
        let db = std::env::temp_dir().join("studio-home").join("studio.db");
        let message = crash_loop_message(&db);
        let expected = registration_dir(&db).join("backups");
        assert!(
            message.contains(&expected.display().to_string()),
            "{message}"
        );
        assert!(message.contains("0.7.12"), "{message}");
    }
}
