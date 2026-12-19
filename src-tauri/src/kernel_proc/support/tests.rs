use super::*;
use crate::kernel_proc::KernelManager;
use crate::release_channel::ReleaseChannel;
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
fn boot_config_carries_crate_version_and_identity_channel() {
    let beta = ReleaseIdentity::for_channel(ReleaseChannel::Beta, "abcdef1");
    let config = KernelBootConfig::from_identity(&beta, None);
    assert_eq!(config.app_version, env!("CARGO_PKG_VERSION"));
    assert_eq!(config.channel, "beta");
    let stable = ReleaseIdentity::for_channel(ReleaseChannel::Stable, "");
    assert_eq!(
        KernelBootConfig::from_identity(&stable, None).channel,
        "stable"
    );
}

#[test]
fn kernel_info_serializes_optional_restored_from_backup_in_snake_case() {
    let plain = KernelInfo {
        url: "http://127.0.0.1:1".into(),
        token: "t".into(),
        restored_from_backup: None,
    };
    let json = serde_json::to_value(&plain).expect("json");
    assert!(json.get("restored_from_backup").is_none());

    let restored = KernelInfo {
        restored_from_backup: Some(RestoredFromBackup {
            backup_file: "studio-20261220T010203Z-0.7.12-to-0.8.0.db".into(),
            created_at: 1_760_000_000_000,
        }),
        ..plain
    };
    let json = serde_json::to_value(&restored).expect("json");
    assert_eq!(
        json["restored_from_backup"]["backup_file"],
        "studio-20261220T010203Z-0.7.12-to-0.8.0.db"
    );
    assert_eq!(
        json["restored_from_backup"]["created_at"],
        1_760_000_000_000_i64
    );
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
        app_version: "0.8.0".into(),
        channel: "stable",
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
