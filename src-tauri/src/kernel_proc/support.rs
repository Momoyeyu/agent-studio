use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Serialize;

use crate::env_sanitize::{current_process_env, EnvEntries};
use crate::legacy_cleanup::LegacyCleanupTimeouts;
use crate::release_channel::ReleaseIdentity;

pub const READY_TIMEOUT: Duration = Duration::from_millis(15_000);
pub const LOCK_RETRY_DEADLINE: Duration = Duration::from_millis(10_000);
pub const LOCK_MAX_ATTEMPTS: u32 = 3;
pub const LOCK_RETRY_BACKOFF_MAX: Duration = Duration::from_millis(500);
pub const SHUTDOWN_RPC_TIMEOUT: Duration = Duration::from_millis(5_000);
pub const TERMINATE_GRACE: Duration = Duration::from_millis(9_000);

pub(super) const READY_LINE_TYPE: &str = "studio-kernel-ready";
pub(super) const LOCKED_LINE_TYPE: &str = "studio-kernel-locked";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum KernelErrorCode {
    NodeNotFound,
    KernelLocked,
    ReadyTimeout,
    SpawnFailed,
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
pub struct KernelInfo {
    pub url: String,
    pub token: String,
}

#[derive(Debug, Clone)]
pub struct KernelBootConfig {
    pub db_path: PathBuf,
    pub studio_home: Option<PathBuf>,
    pub kernel_entry: PathBuf,
    pub resource_dir: Option<PathBuf>,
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

pub fn resolve_kernel_entry(resource_dir: Option<&Path>) -> PathBuf {
    let entry = if let Some(explicit) = std::env::var("AGENT_STUDIO_KERNEL_ENTRY")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        absolutize(Path::new(&explicit))
    } else if let Some(bundled) = resource_dir
        .map(|dir| dir.join("runtime/out/main/kernel/index.js"))
        .filter(|path| path.exists())
    {
        bundled
    } else {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../out/main/kernel/index.js")
    };
    rewrite_asar_unpacked(entry)
}

fn absolutize(path: &Path) -> PathBuf {
    if path.is_absolute() {
        return path.to_path_buf();
    }
    std::env::current_dir()
        .map(|cwd| cwd.join(path))
        .unwrap_or_else(|_| path.to_path_buf())
}

fn rewrite_asar_unpacked(entry: PathBuf) -> PathBuf {
    let text = entry.to_string_lossy();
    for separator in ['/', '\\'] {
        let needle = format!("{separator}app.asar{separator}");
        if let Some(index) = text.find(&needle) {
            let unpacked = format!(
                "{}{separator}app.asar.unpacked{separator}{}",
                &text[..index],
                &text[index + needle.len()..]
            );
            let candidate = PathBuf::from(unpacked);
            if candidate.exists() {
                return candidate;
            }
        }
    }
    entry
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
