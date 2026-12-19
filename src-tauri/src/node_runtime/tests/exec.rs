#![cfg(unix)]

use super::*;
use std::fs;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering as AtomicOrdering};

static NEXT_DIR: AtomicU32 = AtomicU32::new(0);

struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Self {
        let id = NEXT_DIR.fetch_add(1, AtomicOrdering::Relaxed);
        let path =
            std::env::temp_dir().join(format!("as-node-runtime-{}-{id}", std::process::id()));
        fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }

    fn write_script(&self, relative: &str, body: &str, mode: u32) -> PathBuf {
        let path = self.0.join(relative);
        fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
        let source = format!("#!/bin/sh\n[ \"$1\" = \"__warm__\" ] && exit 0\n{body}\n");
        fs::write(&path, source).expect("write script");
        fs::set_permissions(&path, fs::Permissions::from_mode(mode)).expect("chmod");
        if mode & 0o111 != 0 {
            // Absorb macOS first-exec assessment of new scripts so probe timings stay deterministic.
            let _ = Command::new(&path).arg("__warm__").status();
        }
        path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct RealFsHost {
    home: String,
    env: HashMap<String, String>,
    resource_dir: Option<String>,
}

impl NodeHost for RealFsHost {
    fn platform(&self) -> HostPlatform {
        HostPlatform::Unix
    }

    fn home(&self) -> &str {
        &self.home
    }

    fn env(&self, key: &str) -> Option<String> {
        self.env.get(key).cloned()
    }

    fn path_exists(&self, path: &str) -> bool {
        Path::new(path).exists()
    }

    fn list_dir(&self, path: &str) -> Option<Vec<String>> {
        SystemHost::new(None).list_dir(path)
    }

    fn where_node(&self) -> Vec<String> {
        Vec::new()
    }

    fn probe_major(&self, candidate: &str) -> u32 {
        probe_node_major(candidate, PROBE_TIMEOUT)
    }

    fn resource_dir(&self) -> Option<&str> {
        self.resource_dir.as_deref()
    }
}

fn pid_is_alive(pid: u32) -> bool {
    Command::new("/bin/kill")
        .args(["-0", &pid.to_string()])
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|status| status.success())
}

#[test]
fn finds_node_through_symlink_in_path_with_spaces_and_cjk() {
    let dir = TempDir::new();
    let real = dir.write_script("with space 中文 (x86)/node", "echo 24", 0o755);
    let bin_dir = dir.0.join("bin dir");
    fs::create_dir_all(&bin_dir).expect("mkdir bin");
    let link = bin_dir.join("node");
    symlink(&real, &link).expect("symlink");
    let dangling = dir.0.join("dangling-node");
    symlink(dir.0.join("missing-target"), &dangling).expect("dangling symlink");

    assert!(link.exists());
    assert!(!dangling.exists());
    let host = RealFsHost {
        home: dir.0.to_string_lossy().into_owned(),
        env: env_map(&[
            ("AGENT_STUDIO_NODE", dangling.to_str().expect("utf8")),
            ("PATH", bin_dir.to_str().expect("utf8")),
        ]),
        resource_dir: None,
    };
    assert_eq!(
        find_node24_with(&host).ok(),
        link.to_str().map(str::to_string)
    );
}

#[test]
fn discovers_symlinked_nvm_version_directory_via_real_readdir() {
    let dir = TempDir::new();
    let real_version = dir.0.join("store/node-v24.3.0");
    dir.write_script("store/node-v24.3.0/bin/node", "echo 24", 0o755);
    let nvm_root = dir.0.join(".nvm/versions/node");
    fs::create_dir_all(&nvm_root).expect("mkdir nvm");
    symlink(&real_version, nvm_root.join("v24.3.0")).expect("symlink nvm version");
    dir.write_script(".nvm/versions/node/v22.1.0/bin/node", "echo 22", 0o755);

    let host = RealFsHost {
        home: dir.0.to_string_lossy().into_owned(),
        env: HashMap::new(),
        resource_dir: None,
    };
    let expected = nvm_root.join("v24.3.0/bin/node");
    assert_eq!(
        find_node24_with(&host).ok(),
        expected.to_str().map(str::to_string)
    );
}

#[test]
fn prefers_real_bundled_node_under_spaced_cjk_resource_dir_and_falls_back_when_non_exec() {
    let dir = TempDir::new();
    let resources = dir
        .0
        .join("with space 中文/Agent Studio.app/Contents/Resources");
    let bundled = dir.write_script(
        "with space 中文/Agent Studio.app/Contents/Resources/runtime/node/bin/node",
        r#"[ "$1" = "-p" ] && [ "$2" = 'process.versions.node.split(".")[0]' ] && echo 24"#,
        0o755,
    );
    let path_node = dir.write_script("path-bin/node", "echo 25", 0o755);
    let host = RealFsHost {
        home: dir.0.to_string_lossy().into_owned(),
        env: env_map(&[("PATH", dir.0.join("path-bin").to_str().expect("utf8"))]),
        resource_dir: Some(resources.to_string_lossy().into_owned()),
    };
    assert_eq!(
        find_node24_with(&host).ok(),
        bundled.to_str().map(str::to_string)
    );

    fs::set_permissions(&bundled, fs::Permissions::from_mode(0o644)).expect("chmod 0644");
    assert_eq!(
        find_node24_with(&host).ok(),
        path_node.to_str().map(str::to_string)
    );
}

#[test]
fn rejects_nonzero_exit_and_non_executable_candidates() {
    let dir = TempDir::new();
    let script = dir.write_script("bad-node", "echo 24; exit 1", 0o755);
    assert_eq!(
        probe_node_major(script.to_str().expect("utf8"), PROBE_TIMEOUT),
        0
    );
    let non_exec = dir.write_script("non-exec-node", "echo 24", 0o644);
    assert_eq!(
        probe_node_major(non_exec.to_str().expect("utf8"), PROBE_TIMEOUT),
        0
    );
}

#[test]
fn times_out_kills_and_reaps_hanging_probe() {
    let dir = TempDir::new();
    let script = dir.write_script("slow-node", "echo $$ > \"$0.pid\"; exec sleep 30", 0o755);
    let started = Instant::now();
    let major = probe_node_major(script.to_str().expect("utf8"), Duration::from_secs(1));
    assert_eq!(major, 0);
    assert!(started.elapsed() < Duration::from_secs(5));
    let pid: u32 = fs::read_to_string(format!("{}.pid", script.display()))
        .expect("pid file")
        .trim()
        .parse()
        .expect("pid");
    assert!(!pid_is_alive(pid), "probe child {pid} was not reaped");
}

#[test]
fn returns_version_promptly_when_grandchild_holds_stdout_open() {
    let dir = TempDir::new();
    let script = dir.write_script(
        "grandchild-node",
        "sleep 10 & echo $! > \"$0.pid\"; echo 24",
        0o755,
    );
    let started = Instant::now();
    let major = probe_node_major(script.to_str().expect("utf8"), PROBE_TIMEOUT);
    let elapsed = started.elapsed();
    let pid: u32 = fs::read_to_string(format!("{}.pid", script.display()))
        .expect("pid file")
        .trim()
        .parse()
        .expect("pid");
    let _ = Command::new("/bin/kill").arg(pid.to_string()).status();
    assert_eq!(major, 24);
    assert!(elapsed < Duration::from_secs(2), "took {elapsed:?}");
}

#[test]
fn strips_hazardous_node_env_and_passes_exact_probe_args() {
    use std::ffi::OsStr;
    let dir = TempDir::new();
    let script = dir.write_script(
        "arg-check-node",
        r#"[ "$1" = "-p" ] && [ "$2" = 'process.versions.node.split(".")[0]' ] && echo 26"#,
        0o755,
    );
    let command = hidden_command(script.to_str().expect("utf8"), &["-p", NODE_VERSION_SCRIPT]);
    for key in PROBE_STRIPPED_ENV_KEYS {
        assert!(
            command
                .get_envs()
                .any(|(name, value)| name == OsStr::new(key) && value.is_none()),
            "{key} must be removed"
        );
    }
    assert_eq!(
        probe_node_major(script.to_str().expect("utf8"), PROBE_TIMEOUT),
        26
    );
}

#[test]
fn non_utf8_env_value_decodes_lossily_keeping_valid_path_entries() {
    use std::os::unix::ffi::OsStrExt;
    let decoded = decode_env(std::ffi::OsStr::from_bytes(b"/tmp/\xff:/usr/bin"));
    assert_eq!(decoded, "/tmp/\u{FFFD}:/usr/bin");
    assert_eq!(decoded.split(':').filter(|dir| !dir.is_empty()).count(), 2);
}
