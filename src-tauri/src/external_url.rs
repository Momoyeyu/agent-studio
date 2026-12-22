use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::mpsc;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use tauri::Url;

use crate::node_runtime::trim_js_whitespace;

pub const MAX_EXTERNAL_URL_LENGTH: usize = 8192;
const OPENER_QUEUE_CAPACITY: usize = 8;
const OPENER_DEDUP_WINDOW: Duration = Duration::from_millis(500);
const MAX_RECENT_URLS: usize = 64;

const EXECUTABLE_FILE_EXTENSIONS: [&str; 29] = [
    // Windows executables, scripts, installers, and shell associations
    ".exe", ".bat", ".cmd", ".com", ".msi", ".ps1", ".vbs", ".vbe", ".js", ".jse", ".wsf", ".wsh",
    ".scr", ".hta", ".lnk", ".reg", ".pif", ".cpl", ".msc",
    // macOS bundles, scripts, and installers
    ".app", ".command", ".sh", ".dmg", ".pkg",
    // Cross-platform script / bytecode handlers associated on Windows & macOS
    ".py", ".pyw", ".pl", ".rb", ".jar",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExternalUrlTarget {
    External(String),
    File(String),
}

// Rust port of `classifyExternalUrl` (`src/shared/ipc.ts:124-151`).
pub fn classify_external_url(raw: &str) -> Option<ExternalUrlTarget> {
    let trimmed = trim_js_whitespace(raw);
    if trimmed.is_empty()
        || trimmed.encode_utf16().count() > MAX_EXTERNAL_URL_LENGTH
        || trimmed.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
    {
        return None;
    }
    let parsed = Url::parse(trimmed).ok()?;
    match parsed.scheme() {
        "http" | "https" => {
            let has_host = parsed.host_str().is_some_and(|host| !host.is_empty());
            has_host.then(|| ExternalUrlTarget::External(parsed.into()))
        }
        "mailto" => is_valid_mailto_address(parsed.path())
            .then(|| ExternalUrlTarget::External(parsed.into())),
        "file" => {
            // `url` normalizes both empty host and `localhost` (any case) to `host_str() == None`.
            if parsed.host_str().is_some() {
                return None;
            }
            let path = parsed.path();
            if path.is_empty() || path == "/" {
                return None;
            }
            let lower = path.to_ascii_lowercase();
            if lower.contains("%2f") || lower.contains("%5c") || lower.contains("%00") {
                return None;
            }
            Some(ExternalUrlTarget::File(parsed.into()))
        }
        _ => None,
    }
}

// Rust port of `isExecutableFilePath` (`src/shared/ipc.ts:105-122`). On Windows, trailing dots and
// spaces are stripped from the basename first because Win32 strips them before executing.
pub fn is_executable_file_path(file_path: &str) -> bool {
    if file_path.is_empty() {
        return false;
    }
    let normalized = file_path.trim_end_matches(['/', '\\']);
    let slash_index = normalized.rfind(['/', '\\']);
    let raw_base = match slash_index {
        Some(index) => &normalized[index + 1..],
        None => normalized,
    };
    let raw_base = if cfg!(windows) {
        raw_base.trim_end_matches(['.', ' '])
    } else {
        raw_base
    };
    let base_name = raw_base.to_lowercase();
    let Some(dot_index) = base_name.rfind('.') else {
        return false;
    };
    if dot_index == 0 {
        return false;
    }
    EXECUTABLE_FILE_EXTENSIONS.contains(&&base_name[dot_index..])
}

// Some URL parsers leave the historical drive separator intact. Only a
// leading drive segment in a local file URL is eligible for conversion.
#[cfg(any(windows, test))]
fn normalize_windows_file_drive(mut parsed: Url) -> Url {
    let path = parsed.path();
    if parsed.scheme() == "file"
        && parsed.host_str().is_none()
        && matches!(path.as_bytes(), [b'/', drive, b'|', b'/', ..] if drive.is_ascii_alphabetic())
    {
        let mut normalized = path.to_string();
        normalized.replace_range(2..3, ":");
        parsed.set_path(&normalized);
    }
    parsed
}

pub fn file_url_to_local_path(href: &str) -> Option<PathBuf> {
    let parsed = Url::parse(href).ok()?;
    #[cfg(windows)]
    let parsed = normalize_windows_file_drive(parsed);
    parsed.to_file_path().ok()
}

static OPENER_QUEUE: OnceLock<Option<mpsc::SyncSender<String>>> = OnceLock::new();

// Navigation hooks only forward `external` targets (http/https/mailto); `file:` popups are dropped,
// as wired by `guard_navigation` and `guard_new_window` (`src-tauri/src/navigation.rs:120-131`). A
// single bounded worker with short-window dedup prevents thread/browser floods from rapid or iframe
// navigations.
pub fn open_denied_if_external(url: &Url) {
    if crate::quit::is_quitting() {
        return;
    }
    if url
        .host_str()
        .is_some_and(|host| host.eq_ignore_ascii_case("tauri.localhost"))
    {
        return;
    }
    let Some(ExternalUrlTarget::External(target)) = classify_external_url(url.as_str()) else {
        return;
    };
    let sender = OPENER_QUEUE.get_or_init(|| {
        let (sender, receiver) = mpsc::sync_channel::<String>(OPENER_QUEUE_CAPACITY);
        match std::thread::Builder::new()
            .name("external-opener".into())
            .spawn(move || opener_worker(&receiver))
        {
            Ok(_) => Some(sender),
            Err(_) => None,
        }
    });
    if let Some(sender) = sender {
        let _ = sender.try_send(target);
    }
}

fn opener_worker(receiver: &mpsc::Receiver<String>) {
    let mut recent: HashMap<String, Instant> = HashMap::new();
    while let Ok(target) = receiver.recv() {
        let now = Instant::now();
        recent.retain(|_, opened_at| now.duration_since(*opened_at) < OPENER_DEDUP_WINDOW);
        if recent.contains_key(&target) || recent.len() >= MAX_RECENT_URLS {
            continue;
        }
        if crate::quit::is_quitting() {
            continue;
        }
        recent.insert(target.clone(), now);
        let _ = tauri_plugin_opener::open_url(target, None::<&str>);
    }
}

fn is_valid_mailto_address(path: &str) -> bool {
    // `/^[^\s@/?#]+@[^\s@/?#]+$/`
    let Some((local, domain)) = path.split_once('@') else {
        return false;
    };
    let is_valid_part = |part: &str| {
        !part.is_empty()
            && !part
                .chars()
                .any(|c| c.is_whitespace() || matches!(c, '@' | '/' | '?' | '#'))
    };
    is_valid_part(local) && is_valid_part(domain)
}

#[cfg(test)]
mod tests;
