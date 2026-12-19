use std::path::{Component, Path, PathBuf};
use std::time::Duration;

#[cfg(unix)]
mod sys {
    use std::ffi::c_int;

    pub const EPERM: c_int = 1;
    pub const SIGTERM: c_int = 15;

    extern "C" {
        fn kill(pid: c_int, sig: c_int) -> c_int;
    }

    #[cfg(any(target_os = "macos", target_os = "ios", target_os = "freebsd"))]
    extern "C" {
        fn __error() -> *mut c_int;
    }

    #[cfg(not(any(target_os = "macos", target_os = "ios", target_os = "freebsd")))]
    extern "C" {
        fn __errno_location() -> *mut c_int;
    }

    fn errno() -> c_int {
        #[cfg(any(target_os = "macos", target_os = "ios", target_os = "freebsd"))]
        // SAFETY: `__error` returns a valid thread-local errno pointer.
        unsafe {
            *__error()
        }
        #[cfg(not(any(target_os = "macos", target_os = "ios", target_os = "freebsd")))]
        // SAFETY: `__errno_location` returns a valid thread-local errno pointer.
        unsafe {
            *__errno_location()
        }
    }

    pub fn signal_zero(pid: u32) -> Result<(), c_int> {
        let Ok(raw) = c_int::try_from(pid) else {
            return Err(3);
        };
        // SAFETY: signal 0 performs existence/permission checking only.
        if unsafe { kill(raw, 0) } == 0 {
            return Ok(());
        }
        Err(errno())
    }

    pub fn send_sigterm(pid: u32) {
        // Never signal pid 0 (process group); exact positive PIDs only.
        if pid == 0 {
            return;
        }
        if let Ok(raw) = c_int::try_from(pid) {
            // SAFETY: exact positive PID signal; errors (e.g. ESRCH) are ignored.
            unsafe {
                kill(raw, SIGTERM);
            }
        }
    }
}

#[cfg(windows)]
mod sys {
    use std::ffi::c_void;

    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const SYNCHRONIZE: u32 = 0x0010_0000;
    const WAIT_TIMEOUT: u32 = 0x0000_0102;
    const ERROR_ACCESS_DENIED: u32 = 5;

    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
        fn WaitForSingleObject(handle: *mut c_void, milliseconds: u32) -> u32;
        fn CloseHandle(handle: *mut c_void) -> i32;
        fn GetLastError() -> u32;
    }

    pub fn is_running(pid: u32) -> bool {
        // SAFETY: handle is checked for null and always closed before returning.
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, 0, pid);
            if handle.is_null() {
                // Match Node `process.kill(pid, 0)` mapping access-denied to EPERM (alive).
                return GetLastError() == ERROR_ACCESS_DENIED;
            }
            // Signaled => exited; avoids confusing exit code 259 (STILL_ACTIVE) with a live process.
            let status = WaitForSingleObject(handle, 0);
            CloseHandle(handle);
            status == WAIT_TIMEOUT
        }
    }
}

pub fn pid_is_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        match sys::signal_zero(pid) {
            Ok(()) => true,
            Err(code) => code == sys::EPERM,
        }
    }
    #[cfg(windows)]
    {
        sys::is_running(pid)
    }
}

pub fn send_sigterm(pid: u32) {
    #[cfg(unix)]
    sys::send_sigterm(pid);
    #[cfg(windows)]
    let _ = pid;
}

// Resolves symlinks on the deepest existing ancestor first (so `..` after a symlink follows POSIX
// realpath semantics), then lexically normalizes only the non-existent tail. This lets a fresh
// `studio.db` under macOS `/var` -> `/private/var` compare equal to its real path.
pub fn canonicalize_for_compare(path: &Path) -> PathBuf {
    let absolute = absolutize(path);
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    let mut cursor = absolute.as_path();
    loop {
        if let Ok(real) = std::fs::canonicalize(cursor) {
            let mut resolved = strip_unc_prefix(real);
            for part in tail.iter().rev() {
                resolved.push(part);
            }
            return normalize_lexically(&resolved);
        }
        let Some(name) = cursor.file_name() else {
            return normalize_lexically(&absolute);
        };
        tail.push(name.to_os_string());
        let Some(parent) = cursor.parent() else {
            return normalize_lexically(&absolute);
        };
        cursor = parent;
    }
}

pub(crate) fn absolutize(path: &Path) -> PathBuf {
    if path.is_absolute() {
        return path.to_path_buf();
    }
    std::env::current_dir()
        .map(|cwd| cwd.join(path))
        .unwrap_or_else(|_| path.to_path_buf())
}

pub(crate) fn normalize_lexically(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized
}

pub fn paths_match(a: &Path, b: &Path) -> bool {
    let left = canonicalize_for_compare(a);
    let right = canonicalize_for_compare(b);
    if cfg!(windows) {
        return left.to_string_lossy().to_lowercase() == right.to_string_lossy().to_lowercase();
    }
    left == right
}

pub fn registration_dir(db_path: &Path) -> PathBuf {
    let absolute = normalize_lexically(&absolutize(db_path));
    absolute
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn strip_unc_prefix(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let text = path.to_string_lossy();
        if let Some(stripped) = text.strip_prefix(r"\\?\") {
            if !stripped.starts_with("UNC\\") {
                return PathBuf::from(stripped);
            }
        }
    }
    path
}

// Tauri's `resource_dir()` canonicalizes the exe path on Windows (`\\?\C:\...`). Spawning the
// bundled Node by a verbatim path leaks `\\?\` into `process.execPath` and the generated
// `studio.cmd` shim, which `cmd.exe` cannot run. Strip it only for short drive-letter paths:
// `\\?\UNC\` and >= MAX_PATH paths keep the prefix because the executable is not `longPathAware`.
pub(crate) fn simplify_verbatim_path(path: PathBuf) -> PathBuf {
    const MAX_LEGACY_PATH_UTF16: usize = 260;
    let Some(stripped) = path.to_str().and_then(|text| text.strip_prefix(r"\\?\")) else {
        return path;
    };
    let bytes = stripped.as_bytes();
    let is_drive_absolute = bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && matches!(bytes[2], b'\\' | b'/');
    if is_drive_absolute && stripped.encode_utf16().count() < MAX_LEGACY_PATH_UTF16 {
        return PathBuf::from(stripped);
    }
    path
}

pub fn sleep_until(deadline: std::time::Instant, step: Duration) -> bool {
    let now = std::time::Instant::now();
    if now >= deadline {
        return false;
    }
    std::thread::sleep(step.min(deadline - now));
    true
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::process::{Command, Stdio};

    #[test]
    fn pid_liveness_tracks_spawn_and_reap() {
        assert!(!pid_is_alive(0));
        assert!(pid_is_alive(std::process::id()));
        let mut child = Command::new("/bin/sleep")
            .arg("30")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn sleep");
        let pid = child.id();
        assert!(pid_is_alive(pid));
        send_sigterm(pid);
        let _ = child.wait();
        assert!(!pid_is_alive(pid));
    }

    #[test]
    fn paths_match_resolves_symlinked_temp_dir() {
        let temp = std::env::temp_dir().join("studio.db");
        let real_temp = std::fs::canonicalize(std::env::temp_dir())
            .expect("canonical temp")
            .join("studio.db");
        assert!(paths_match(&temp, &real_temp));
        assert!(!paths_match(&temp, Path::new("/nonexistent/other.db")));
        assert_eq!(
            registration_dir(Path::new("relative/studio.db")),
            std::env::current_dir().expect("cwd").join("relative")
        );
    }
}

#[cfg(test)]
mod verbatim_tests {
    use super::simplify_verbatim_path;
    use std::path::PathBuf;

    #[test]
    fn strips_verbatim_prefix_only_for_short_drive_paths() {
        assert_eq!(
            simplify_verbatim_path(PathBuf::from(
                r"\\?\C:\Users\中文 用户\AppData\Local\Agent Studio"
            )),
            PathBuf::from(r"C:\Users\中文 用户\AppData\Local\Agent Studio")
        );
        for kept in [
            r"\\?\UNC\server\share\Agent Studio",
            r"\\?\Volume{00000000-0000-0000-0000-000000000000}\App",
            r"\\?\C:relative",
            r"C:\Program Files\Agent Studio",
            "/Applications/Agent Studio.app/Contents/Resources",
        ] {
            assert_eq!(
                simplify_verbatim_path(PathBuf::from(kept)),
                PathBuf::from(kept),
                "{kept}"
            );
        }
        let long = format!(r"\\?\C:\{}", "a".repeat(260));
        assert_eq!(
            simplify_verbatim_path(PathBuf::from(&long)),
            PathBuf::from(&long)
        );
        let boundary = format!(r"\\?\C:\{}", "a".repeat(256));
        assert_eq!(boundary.encode_utf16().count() - 4, 259);
        assert_eq!(
            simplify_verbatim_path(PathBuf::from(&boundary)),
            PathBuf::from(boundary.trim_start_matches(r"\\?\"))
        );
    }
}
