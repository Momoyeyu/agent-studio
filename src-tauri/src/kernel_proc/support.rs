use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Serialize;

use crate::env_sanitize::{current_process_env, EnvEntries};
use crate::legacy_cleanup::LegacyCleanupTimeouts;
use crate::process_util::absolutize;
use crate::release_channel::ReleaseIdentity;

pub const READY_TIMEOUT: Duration = Duration::from_millis(15_000);
pub const LOCK_RETRY_DEADLINE: Duration = Duration::from_millis(10_000);
pub const LOCK_MAX_ATTEMPTS: u32 = 3;
pub const LOCK_RETRY_BACKOFF_MAX: Duration = Duration::from_millis(500);
pub const SHUTDOWN_RPC_TIMEOUT: Duration = Duration::from_millis(5_000);
pub const TERMINATE_GRACE: Duration = Duration::from_millis(9_000);

pub(super) const READY_LINE_TYPE: &str = "studio-kernel-ready";
pub(super) const LOCKED_LINE_TYPE: &str = "studio-kernel-locked";
const BUNDLED_KERNEL_ENTRY_SEGMENTS: [&str; 5] = ["runtime", "out", "main", "kernel", "index.js"];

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
    pub kernel_entry: Result<PathBuf, KernelError>,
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
mod tests {
    use super::*;
    use crate::kernel_proc::KernelManager;
    use std::io::ErrorKind;
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::time::Instant;

    static NEXT_DIR: AtomicU32 = AtomicU32::new(0);

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            let id = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
            let path =
                std::env::temp_dir().join(format!("as-kernel-entry-{}-{id}", std::process::id()));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).expect("mkdir");
            Self(path)
        }

        fn write_bundled_entry(&self) -> PathBuf {
            let entry = BUNDLED_KERNEL_ENTRY_SEGMENTS
                .iter()
                .fold(self.0.clone(), |path, segment| path.join(segment));
            std::fs::create_dir_all(entry.parent().expect("parent")).expect("mkdir entry");
            std::fs::write(&entry, "// kernel\n").expect("write entry");
            entry
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn assert_spawn_failed(result: Result<PathBuf, KernelError>) -> KernelError {
        let error = result.expect_err("must fail closed");
        assert_eq!(error.code, KernelErrorCode::SpawnFailed);
        assert!(!error.message.is_empty());
        assert!(
            error.message.contains("Reinstall Agent Studio"),
            "{error:?}"
        );
        let json = serde_json::to_value(&error).expect("json");
        assert_eq!(json["code"], "spawn_failed");
        error
    }

    #[test]
    fn bundled_entry_wins_over_dev_fallback_and_explicit_wins_over_all() {
        let dir = TempDir::new();
        let bundled = dir.write_bundled_entry();
        let fallback = PathBuf::from("/dev/out/main/kernel/index.js");
        assert_eq!(
            resolve_kernel_entry_with(None, Some(&dir.0), Some(fallback.clone())),
            Ok(bundled.clone())
        );
        assert_eq!(
            resolve_kernel_entry_with(Some("   "), Some(&dir.0), Some(fallback)),
            Ok(bundled)
        );
        let explicit = dir.0.join("custom entry.js");
        assert_eq!(
            resolve_kernel_entry_with(
                Some(&format!("  {}  ", explicit.display())),
                Some(&dir.0),
                None
            ),
            Ok(explicit)
        );
        let relative = resolve_kernel_entry_with(Some("relative/kernel.js"), None, None)
            .expect("explicit relative path");
        assert!(relative.is_absolute());
        assert!(relative.ends_with("relative/kernel.js"));
    }

    #[test]
    fn dev_fallback_applies_only_when_bundled_entry_is_missing() {
        let dir = TempDir::new();
        let fallback = PathBuf::from("/dev/out/main/kernel/index.js");
        assert_eq!(
            resolve_kernel_entry_with(None, Some(&dir.0), Some(fallback.clone())),
            Ok(fallback.clone())
        );
        assert_eq!(
            resolve_kernel_entry_with(None, None, Some(fallback.clone())),
            Ok(fallback)
        );
    }

    #[test]
    fn release_semantics_fail_closed_without_resource_dir_or_bundled_entry() {
        let no_dir = assert_spawn_failed(resolve_kernel_entry_with(None, None, None));
        assert!(no_dir.message.contains("resource directory"), "{no_dir:?}");
        assert_spawn_failed(resolve_kernel_entry_with(None, Some(Path::new("")), None));

        let empty = TempDir::new();
        let missing = assert_spawn_failed(resolve_kernel_entry_with(None, Some(&empty.0), None));
        let expected = BUNDLED_KERNEL_ENTRY_SEGMENTS
            .iter()
            .fold(empty.0.clone(), |path, segment| path.join(segment));
        assert!(
            missing.message.contains(&expected.display().to_string()),
            "{missing:?}"
        );
    }

    #[test]
    fn directory_or_broken_symlink_entry_is_not_accepted_as_bundled_kernel() {
        let dir = TempDir::new();
        let entry = BUNDLED_KERNEL_ENTRY_SEGMENTS
            .iter()
            .fold(dir.0.clone(), |path, segment| path.join(segment));
        std::fs::create_dir_all(&entry).expect("mkdir as index.js");
        assert_spawn_failed(resolve_kernel_entry_with(None, Some(&dir.0), None));

        #[cfg(unix)]
        {
            std::fs::remove_dir(&entry).expect("remove dir");
            std::os::unix::fs::symlink(dir.0.join("missing-target.js"), &entry).expect("symlink");
            assert_spawn_failed(resolve_kernel_entry_with(None, Some(&dir.0), None));
        }
    }

    #[cfg(any(debug_assertions, feature = "kernel-smoke"))]
    #[test]
    fn debug_and_smoke_builds_keep_source_tree_fallback() {
        let entry = resolve_kernel_entry(None).expect("dev fallback");
        assert!(entry.is_absolute());
        let has_explicit =
            std::env::var("AGENT_STUDIO_KERNEL_ENTRY").is_ok_and(|value| !value.trim().is_empty());
        if !has_explicit {
            assert!(entry.ends_with("out/main/kernel/index.js"));
        }
    }

    #[cfg(not(any(debug_assertions, feature = "kernel-smoke")))]
    #[test]
    fn release_build_fails_closed_for_missing_runtime() {
        assert_spawn_failed(resolve_kernel_entry(None));
        let empty = TempDir::new();
        assert_spawn_failed(resolve_kernel_entry(Some(&empty.0)));
        let staged = TempDir::new();
        let bundled = staged.write_bundled_entry();
        assert_eq!(resolve_kernel_entry(Some(&staged.0)), Ok(bundled));
    }

    #[test]
    fn missing_kernel_entry_fails_before_legacy_cleanup_and_node_discovery() {
        let dir = TempDir::new();
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        listener.set_nonblocking(true).expect("nonblocking");
        let port = listener.local_addr().expect("addr").port();
        std::fs::write(
            dir.0.join("kernel-daemon.json"),
            serde_json::json!({
                "pid": std::process::id(),
                "url": format!("http://127.0.0.1:{port}"),
                "token": "legacy-token",
                "db_path": dir.0.join("studio.db").to_string_lossy(),
            })
            .to_string(),
        )
        .expect("registration");
        let config = KernelBootConfig {
            db_path: dir.0.join("studio.db"),
            studio_home: Some(dir.0.clone()),
            kernel_entry: Err(missing_runtime_error("test runtime is missing".into())),
            resource_dir: None,
            base_env: vec![("PATH".into(), String::new())],
            ready_timeout: Duration::from_secs(1),
            lock_deadline: Duration::from_secs(1),
            legacy_timeouts: LegacyCleanupTimeouts {
                rpc: Duration::from_secs(5),
                exit_poll: Duration::from_secs(5),
                poll_interval: Duration::from_millis(20),
                cmdline_probe: Duration::from_millis(500),
                post_signal: Duration::from_secs(1),
            },
        };

        let started = Instant::now();
        let error = KernelManager::new().boot_blocking(&config).unwrap_err();
        assert_eq!(error.code, KernelErrorCode::SpawnFailed);
        assert!(error.message.contains("test runtime is missing"));
        assert!(started.elapsed() < Duration::from_millis(500));
        assert_eq!(
            listener
                .accept()
                .expect_err("legacy daemon must not be contacted")
                .kind(),
            ErrorKind::WouldBlock
        );
    }
}
