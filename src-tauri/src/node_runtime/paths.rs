use std::cmp::Ordering;

use super::normalize::join_path;
use super::{HostPlatform, NodeHost};

// `scripts/stage-tauri-runtime.mjs` stages `runtime/node/bin/<node|node.exe>` on every platform;
// Windows also accepts the official Node zip layout (`runtime/node/node.exe`) as a fallback.
pub(super) fn push_bundled_candidates(
    platform: HostPlatform,
    resource_dir: Option<&str>,
    candidates: &mut Vec<String>,
) {
    let Some(dir) = resource_dir.filter(|dir| !dir.is_empty()) else {
        return;
    };
    candidates.push(join_path(
        platform,
        dir,
        &["runtime", "node", "bin", platform.node_binary()],
    ));
    if platform.is_windows() {
        candidates.push(join_path(platform, dir, &["runtime", "node", "node.exe"]));
    }
}

pub(super) fn push_windows_candidates(host: &impl NodeHost, candidates: &mut Vec<String>) {
    let platform = HostPlatform::Windows;
    let home = host.home();
    let program_files = host
        .env("ProgramFiles")
        .unwrap_or_else(|| r"C:\Program Files".to_string());
    let program_files_x86 = host
        .env("ProgramFiles(x86)")
        .filter(|value| !value.is_empty());
    let local_app_data = host
        .env("LOCALAPPDATA")
        .unwrap_or_else(|| join_path(platform, home, &["AppData", "Local"]));
    let app_data = host
        .env("APPDATA")
        .unwrap_or_else(|| join_path(platform, home, &["AppData", "Roaming"]));
    candidates.push(join_path(platform, &program_files, &["nodejs", "node.exe"]));
    if let Some(dir) = program_files_x86 {
        candidates.push(join_path(platform, &dir, &["nodejs", "node.exe"]));
    }
    for (base, tail) in [
        (&local_app_data, &["Programs", "nodejs", "node.exe"][..]),
        (&local_app_data, &["Volta", "bin", "node.exe"]),
        (
            &local_app_data,
            &["Microsoft", "WinGet", "Links", "node.exe"],
        ),
        (&app_data, &["nvm", "current", "node.exe"]),
    ] {
        candidates.push(join_path(platform, base, tail));
    }
    for tail in [
        &["scoop", "shims", "node.exe"][..],
        &["scoop", "apps", "nodejs", "current", "node.exe"],
        &[".fnm", "aliases", "default", "node.exe"],
    ] {
        candidates.push(join_path(platform, home, tail));
    }
    if let Some(symlink) = host.env("NVM_SYMLINK").filter(|value| !value.is_empty()) {
        candidates.push(join_path(platform, &symlink, &["node.exe"]));
    }
    if let Some(nvm_home) = host.env("NVM_HOME").filter(|value| !value.is_empty()) {
        candidates.push(join_path(platform, &nvm_home, &["current", "node.exe"]));
    }
    candidates.push("node.exe".to_string());
    candidates.push("node".to_string());
}

pub(super) fn push_unix_candidates(host: &impl NodeHost, candidates: &mut Vec<String>) {
    let platform = HostPlatform::Unix;
    let home = host.home();
    let nvm_root = join_path(platform, home, &[".nvm", "versions", "node"]);
    if host.path_exists(&nvm_root) {
        // An unreadable or non-directory nvm root falls through to the remaining candidates.
        if let Some(entries) = host.list_dir(&nvm_root) {
            let mut versions: Vec<String> = entries
                .into_iter()
                .filter(|name| is_nvm_version_dir(name))
                .collect();
            // Pre-sort by byte order so numeric ties (e.g. leading zeros) are deterministic across filesystems.
            versions.sort();
            versions.sort_by(|a, b| compare_nvm_versions_desc(a, b));
            for version in versions {
                candidates.push(join_path(platform, &nvm_root, &[&version, "bin", "node"]));
            }
        }
    }
    for tail in [
        &[".local", "bin", "node"][..],
        &[".local", "share", "mise", "shims", "node"],
        &[".asdf", "shims", "node"],
        &[".volta", "bin", "node"],
    ] {
        candidates.push(join_path(platform, home, tail));
    }
    for fixed in [
        "/opt/homebrew/bin/node",
        "/usr/local/bin/node",
        "/usr/bin/node",
    ] {
        candidates.push(fixed.to_string());
    }
}

pub(super) fn is_nvm_version_dir(name: &str) -> bool {
    let Some(rest) = name.strip_prefix('v') else {
        return false;
    };
    let mut parts = rest.split('.');
    let (Some(major), Some(minor), Some(patch), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    [major, minor, patch]
        .iter()
        .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
}

fn compare_numeric_digits(a: &str, b: &str) -> Ordering {
    let a_trimmed = a.trim_start_matches('0');
    let b_trimmed = b.trim_start_matches('0');
    a_trimmed
        .len()
        .cmp(&b_trimmed.len())
        .then_with(|| a_trimmed.cmp(b_trimmed))
}

pub(super) fn compare_nvm_versions_desc(a: &str, b: &str) -> Ordering {
    let mut a_parts = a.strip_prefix('v').unwrap_or(a).split('.');
    let mut b_parts = b.strip_prefix('v').unwrap_or(b).split('.');
    for _ in 0..3 {
        let ordering = compare_numeric_digits(
            a_parts.next().unwrap_or_default(),
            b_parts.next().unwrap_or_default(),
        );
        if ordering != Ordering::Equal {
            return ordering.reverse();
        }
    }
    Ordering::Equal
}

pub(super) fn requires_existing_path(candidate: &str) -> bool {
    candidate.contains(['/', '\\'])
}
