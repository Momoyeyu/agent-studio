use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

use super::child::{format_exit_code, spawn_monitor, ChildSlot};
use super::stdio::{drain_kernel_stderr, read_kernel_stdout, ReadyOutcome};
use super::support::{
    KernelBootConfig, KernelError, KernelErrorCode, KernelInfo, RestoredFromBackup,
    LOCKED_LINE_TYPE,
};
use super::KernelManager;
use crate::env_sanitize::build_kernel_env;

const READY_TIMEOUT_MESSAGE: &str = "Timed out waiting for local kernel to start";
const EXIT_GRACE_AFTER_DEATH: Duration = Duration::from_millis(200);
const WAIT_POLL: Duration = Duration::from_millis(25);

pub(super) struct SpawnError {
    pub error: KernelError,
    // Explicit kernel refusals (`studio-kernel-error`, locked) must never trigger G3 restarts.
    pub fail_closed: bool,
}

impl SpawnError {
    fn crash(error: KernelError) -> Self {
        Self {
            error,
            fail_closed: false,
        }
    }

    fn refused(error: KernelError) -> Self {
        Self {
            error,
            fail_closed: true,
        }
    }
}

pub(super) fn locked_error() -> KernelError {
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

type ReadyPayload = (String, Option<RestoredFromBackup>);

impl KernelManager {
    pub(super) fn spawn_kernel(
        &self,
        config: &KernelBootConfig,
        kernel_entry: &Path,
        node_path: &str,
        token: &str,
    ) -> Result<(KernelInfo, Arc<ChildSlot>), SpawnError> {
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
            // Shell-injected build identity for kernel G1 backups; overrides any inherited value.
            .env("AGENT_STUDIO_APP_VERSION", &config.app_version)
            .env("AGENT_STUDIO_CHANNEL", config.channel)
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
            SpawnError::crash(KernelError::new(
                KernelErrorCode::SpawnFailed,
                format!("Failed to spawn local kernel: {error}"),
            ))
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
            Ok((url, restored_from_backup)) => {
                let info = KernelInfo {
                    url,
                    token: token.to_string(),
                    restored_from_backup,
                };
                slot.mark_ready(info.clone());
                Ok((info, slot))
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
    ) -> Result<ReadyPayload, SpawnError> {
        let deadline = Instant::now() + timeout;
        loop {
            if self.is_stopping() {
                return Err(SpawnError::refused(KernelError::internal(
                    "Shell is quitting",
                )));
            }
            if slot.has_exited() {
                // Give the stdout reader a brief moment to deliver a final ready/locked/error line.
                return match receiver.recv_timeout(EXIT_GRACE_AFTER_DEATH) {
                    Ok(ReadyOutcome::Ready {
                        url,
                        restored_from_backup,
                    }) => Ok((url, restored_from_backup)),
                    Ok(ReadyOutcome::Locked) => Err(SpawnError::refused(locked_error())),
                    Ok(ReadyOutcome::BootError(error)) => Err(SpawnError::refused(error)),
                    Err(_) => Err(SpawnError::crash(exited_error(slot.exit_code()))),
                };
            }
            let now = Instant::now();
            if now >= deadline {
                return match receiver.try_recv() {
                    Ok(ReadyOutcome::Ready {
                        url,
                        restored_from_backup,
                    }) => Ok((url, restored_from_backup)),
                    Ok(ReadyOutcome::Locked) => Err(SpawnError::refused(locked_error())),
                    Ok(ReadyOutcome::BootError(error)) => Err(SpawnError::refused(error)),
                    Err(_) => Err(SpawnError::crash(KernelError::new(
                        KernelErrorCode::ReadyTimeout,
                        READY_TIMEOUT_MESSAGE,
                    ))),
                };
            }
            match receiver.recv_timeout(WAIT_POLL.min(deadline - now)) {
                Ok(ReadyOutcome::Ready {
                    url,
                    restored_from_backup,
                }) => return Ok((url, restored_from_backup)),
                Ok(ReadyOutcome::Locked) => return Err(SpawnError::refused(locked_error())),
                Ok(ReadyOutcome::BootError(error)) => return Err(SpawnError::refused(error)),
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    let code = slot
                        .wait_for_exit(EXIT_GRACE_AFTER_DEATH)
                        .and_then(|status| status.code())
                        .or_else(|| slot.exit_code());
                    return Err(SpawnError::crash(exited_error(code)));
                }
            }
        }
    }
}
