use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Serialize;

use crate::env_sanitize::{current_process_env, EnvEntries};
use crate::legacy_cleanup::LegacyCleanupTimeouts;
use crate::process_util::absolutize;
use crate::release_channel::ReleaseIdentity;

pub const READY_TIMEOUT: Duration = Duration::from_millis(15_000);
// Must stay strictly above `QUIT_BUDGET`, or a slow-but-healthy quit makes the next launch fail
// with `kernel_locked`. Matches `KernelLockWait.defaultTimeout` on the macOS installer side.
pub const LOCK_RETRY_DEADLINE: Duration = Duration::from_millis(15_000);
pub const LOCK_RETRY_BACKOFF_MIN: Duration = Duration::from_millis(100);
pub const LOCK_RETRY_BACKOFF_MAX: Duration = Duration::from_millis(500);
pub const SHUTDOWN_RPC_TIMEOUT: Duration = Duration::from_millis(5_000);
pub const TERMINATE_GRACE: Duration = Duration::from_millis(9_000);

pub(super) const READY_LINE_TYPE: &str = "studio-kernel-ready";
pub(super) const LOCKED_LINE_TYPE: &str = "studio-kernel-locked";
pub(super) const ERROR_LINE_TYPE: &str = "studio-kernel-error";
const BUNDLED_KERNEL_ENTRY_SEGMENTS: [&str; 5] = ["runtime", "out", "main", "kernel", "index.js"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum KernelErrorCode {
    NodeNotFound,
    KernelLocked,
    ReadyTimeout,
    SpawnFailed,
    BackupFailed,
    DbCorrupt,
    KernelCrashLoop,
}

impl KernelErrorCode {
    // Maps a kernel-reported `studio-kernel-error` code; unknown codes fall back to `SpawnFailed`.
    pub(super) fn from_kernel_error_code(code: &str) -> Self {
        match code {
            "backup_failed" => Self::BackupFailed,
            "db_corrupt" => Self::DbCorrupt,
            _ => Self::SpawnFailed,
        }
    }

    pub(super) const fn as_str(self) -> &'static str {
        match self {
            Self::NodeNotFound => "node_not_found",
            Self::KernelLocked => "kernel_locked",
            Self::ReadyTimeout => "ready_timeout",
            Self::SpawnFailed => "spawn_failed",
            Self::BackupFailed => "backup_failed",
            Self::DbCorrupt => "db_corrupt",
            Self::KernelCrashLoop => "kernel_crash_loop",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct KernelError {
    pub code: KernelErrorCode,
    pub message: String,
}

impl KernelError {
    pub(crate) fn new(code: KernelErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub(crate) fn internal(message: impl Into<String>) -> Self {
        Self::new(KernelErrorCode::SpawnFailed, message)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RestoredFromBackup {
    pub backup_file: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct KernelInfo {
    pub url: String,
    pub token: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub restored_from_backup: Option<RestoredFromBackup>,
}

#[derive(Debug, Clone)]
pub struct KernelBootConfig {
    pub db_path: PathBuf,
    pub studio_home: Option<PathBuf>,
    pub kernel_entry: Result<PathBuf, KernelError>,
    pub resource_dir: Option<PathBuf>,
    pub app_version: String,
    pub channel: &'static str,
    pub base_env: EnvEntries,
    pub ready_timeout: Duration,
    pub lock_deadline: Duration,
    pub legacy_timeouts: LegacyCleanupTimeouts,
}

impl KernelBootConfig {
    pub fn from_identity(identity: &ReleaseIdentity, resource_dir: Option<&Path>) -> Self {
        let studio_home = identity.resolve_studio_home();
        let db_path = identity.resolve_db_path(&studio_home);
        Self {
            db_path,
            studio_home: Some(studio_home),
            kernel_entry: resolve_kernel_entry(resource_dir),
            resource_dir: resource_dir.map(Path::to_path_buf),
            app_version: env!("CARGO_PKG_VERSION").to_string(),
            channel: identity.channel.as_str(),
            base_env: current_process_env(),
            ready_timeout: READY_TIMEOUT,
            lock_deadline: LOCK_RETRY_DEADLINE,
            legacy_timeouts: LegacyCleanupTimeouts::default(),
        }
    }
}

pub fn loopback_http_agent(timeout: Duration) -> ureq::Agent {
    ureq::Agent::config_builder()
        .proxy(None)
        .timeout_connect(Some(timeout.min(Duration::from_secs(1))))
        .timeout_global(Some(timeout))
        .http_status_as_error(false)
        .build()
        .into()
}

// Release builds fail closed when the staged `runtime/` kernel is missing: neither the source-tree
// fallback (`CARGO_MANIFEST_DIR`, which would embed build-machine paths) nor the dev-only
// `AGENT_STUDIO_KERNEL_ENTRY` override is compiled outside debug / `kernel-smoke` builds.
pub fn resolve_kernel_entry(resource_dir: Option<&Path>) -> Result<PathBuf, KernelError> {
    #[cfg(any(debug_assertions, feature = "kernel-smoke"))]
    {
        let explicit = std::env::var("AGENT_STUDIO_KERNEL_ENTRY").ok();
        let dev_fallback =
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../out/main/kernel/index.js");
        resolve_kernel_entry_with(explicit.as_deref(), resource_dir, Some(dev_fallback))
    }
    #[cfg(not(any(debug_assertions, feature = "kernel-smoke")))]
    {
        resolve_kernel_entry_with(None, resource_dir, None)
    }
}

fn resolve_kernel_entry_with(
    explicit: Option<&str>,
    resource_dir: Option<&Path>,
    dev_fallback: Option<PathBuf>,
) -> Result<PathBuf, KernelError> {
    if let Some(path) = explicit
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(Path::new)
        .map(absolutize)
    {
        return Ok(path);
    }
    let bundled = resource_dir
        .filter(|dir| !dir.as_os_str().is_empty())
        .map(|dir| {
            BUNDLED_KERNEL_ENTRY_SEGMENTS
                .iter()
                .fold(dir.to_path_buf(), |path, segment| path.join(segment))
        });
    if let Some(existing) = bundled.as_ref().filter(|path| path.is_file()) {
        return Ok(existing.clone());
    }
    if let Some(fallback) = dev_fallback {
        return Ok(fallback);
    }
    Err(match bundled {
        Some(bundled) => missing_runtime_error(format!(
            "the bundled kernel runtime is missing at {}",
            bundled.display()
        )),
        None => missing_runtime_error("the application resource directory is unavailable".into()),
    })
}

fn missing_runtime_error(detail: String) -> KernelError {
    KernelError::new(
        KernelErrorCode::SpawnFailed,
        format!("Local kernel cannot start because {detail}. Reinstall Agent Studio."),
    )
}

pub fn generate_master_token() -> Result<String, KernelError> {
    let mut bytes = [0_u8; 32];
    getrandom::fill(&mut bytes).map_err(|error| {
        KernelError::new(
            KernelErrorCode::SpawnFailed,
            format!("Failed to generate kernel master token: {error}"),
        )
    })?;
    let mut hex = String::with_capacity(64);
    for byte in bytes {
        hex.push(char::from_digit(u32::from(byte >> 4), 16).unwrap_or('0'));
        hex.push(char::from_digit(u32::from(byte & 0x0f), 16).unwrap_or('0'));
    }
    Ok(hex)
}

#[cfg(test)]
mod tests;
