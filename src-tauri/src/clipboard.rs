use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

use serde::Serialize;
use time::macros::format_description;
use time::OffsetDateTime;

use crate::kernel_proc::KernelManager;
use crate::process_util::{absolutize, normalize_lexically};
use crate::release_channel::ReleaseIdentity;

pub const CLIPBOARD_PREVIEW_MAX_BYTES: u64 = 4 * 1024 * 1024;
// Tauri returns command results on macOS via `webview.eval` as a JS literal; cap text so a huge
// clipboard cannot freeze or kill the WebContent process.
pub const CLIPBOARD_TEXT_MAX_BYTES: usize = 4 * 1024 * 1024;
pub const CLIPBOARD_RELEASE_DELAY: Duration = Duration::from_millis(5_000);
pub const CLIPBOARD_MAX_AGE: Duration = Duration::from_secs(7 * 24 * 60 * 60);
pub const CLIPBOARD_MAX_FILES: usize = 200;
const CLIPBOARD_TEMP_SUBDIR: &str = "agent-studio-clipboard";
const UTF8_BOM: &[u8; 3] = b"\xef\xbb\xbf";

mod cleanup;
mod encoding;
mod pasteboard;
mod snapshot;
pub use encoding::encode_base64;
use encoding::random_hex_8;
pub use snapshot::resolve_task_storage_dir;

static CLIPBOARD_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardImageResult {
    pub has_image: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub relative_path: Option<String>,
}

impl ClipboardImageResult {
    pub const fn empty() -> Self {
        Self {
            has_image: false,
            file_path: None,
            relative_path: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ClipboardImagePreview {
    #[serde(rename = "dataUrl")]
    pub data_url: Option<String>,
}

pub fn read_clipboard_image(
    kernel: &KernelManager,
    identity: &ReleaseIdentity,
    task_id: Option<&str>,
) -> Result<ClipboardImageResult, String> {
    let Some(png) = read_clipboard_png()? else {
        return Ok(ClipboardImageResult::empty());
    };
    let temp_dir = std::env::temp_dir();
    let studio_home = identity.resolve_studio_home();
    let resolve_storage_dir = |id: &str| resolve_task_storage_dir(kernel, id, &studio_home);
    persist_clipboard_image(
        &png,
        task_id,
        &resolve_storage_dir,
        &studio_home,
        &temp_dir,
        OffsetDateTime::now_local().ok(),
    )
}

fn read_clipboard_png() -> Result<Option<Vec<u8>>, String> {
    // Serialize OS clipboard access only; CPU-heavy PNG encoding runs outside the lock.
    let image = {
        let _guard = CLIPBOARD_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if !pasteboard::general_pasteboard_has_image() {
            return Ok(None);
        }
        let mut clipboard = arboard::Clipboard::new().map_err(|error| error.to_string())?;
        match clipboard.get_image() {
            Ok(image) => image,
            Err(arboard::Error::ContentNotAvailable) => return Ok(None),
            Err(error) => return Err(error.to_string()),
        }
    };
    encode_rgba_png(image.width, image.height, image.bytes.as_ref())
}

pub fn read_clipboard_text() -> String {
    let _guard = CLIPBOARD_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let result = arboard::Clipboard::new().and_then(|mut clipboard| clipboard.get_text());
    clipboard_text_or_empty(result)
}

fn clipboard_text_or_empty(result: Result<String, arboard::Error>) -> String {
    let text = result.unwrap_or_default();
    if text.len() > CLIPBOARD_TEXT_MAX_BYTES {
        eprintln!(
            "[clipboard] ignoring oversized clipboard text ({} bytes > {} byte limit)",
            text.len(),
            CLIPBOARD_TEXT_MAX_BYTES
        );
        return String::new();
    }
    text
}

pub fn encode_rgba_png(
    width: usize,
    height: usize,
    rgba: &[u8],
) -> Result<Option<Vec<u8>>, String> {
    if width == 0 || height == 0 || rgba.is_empty() {
        return Ok(None);
    }
    let width_u32 = u32::try_from(width).map_err(|_| "Clipboard image is too wide".to_string())?;
    let height_u32 =
        u32::try_from(height).map_err(|_| "Clipboard image is too tall".to_string())?;
    let expected = width
        .checked_mul(height)
        .and_then(|pixels| pixels.checked_mul(4))
        .ok_or_else(|| "Clipboard image dimensions overflow".to_string())?;
    if rgba.len() != expected {
        return Err("Clipboard image buffer size mismatch".to_string());
    }
    let mut out = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out, width_u32, height_u32);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder
            .write_header()
            .map_err(|error| format!("PNG header failed: {error}"))?;
        writer
            .write_image_data(rgba)
            .map_err(|error| format!("PNG encode failed: {error}"))?;
        writer
            .finish()
            .map_err(|error| format!("PNG finish failed: {error}"))?;
    }
    Ok(Some(out))
}

pub fn persist_clipboard_image(
    png_bytes: &[u8],
    task_id: Option<&str>,
    resolve_storage_dir: &dyn Fn(&str) -> Option<PathBuf>,
    studio_home: &Path,
    temp_dir: &Path,
    now: Option<OffsetDateTime>,
) -> Result<ClipboardImageResult, String> {
    if png_bytes.is_empty() {
        return Ok(ClipboardImageResult::empty());
    }
    let file_name = build_clipboard_image_file_name(now.unwrap_or_else(OffsetDateTime::now_utc));
    if let Some(safe_task_id) = sanitize_clipboard_task_id(task_id) {
        if let Some(saved) = try_persist_in_task_storage(
            png_bytes,
            &safe_task_id,
            &file_name,
            resolve_storage_dir,
            studio_home,
        ) {
            return Ok(saved);
        }
    }
    let clipboard_dir = temp_dir.join(CLIPBOARD_TEMP_SUBDIR);
    std::fs::create_dir_all(&clipboard_dir).map_err(|error| error.to_string())?;
    let file_path = clipboard_dir.join(&file_name);
    std::fs::write(&file_path, png_bytes).map_err(|error| error.to_string())?;
    cleanup::prune_clipboard_dir(&clipboard_dir, SystemTime::now());
    Ok(ClipboardImageResult {
        has_image: true,
        file_path: Some(file_path.to_string_lossy().into_owned()),
        relative_path: None,
    })
}

fn try_persist_in_task_storage(
    png_bytes: &[u8],
    task_id: &str,
    file_name: &str,
    resolve_storage_dir: &dyn Fn(&str) -> Option<PathBuf>,
    studio_home: &Path,
) -> Option<ClipboardImageResult> {
    let raw_dir = resolve_storage_dir(task_id)?;
    if raw_dir.as_os_str().is_empty() {
        return None;
    }
    let storage_dir = normalize_lexically(&absolutize(&raw_dir));
    storage_dir.parent()?;
    let clipboard_dir = normalize_lexically(&storage_dir.join("clipboard"));
    // Only legacy `<repo>/.agent-studio/tasks/<id>` roots keep `.gitignore` protection and a
    // repo-relative `@` mention path; studio-home storage is outside user repositories.
    let relative_path = match legacy_project_root(&storage_dir, task_id, studio_home) {
        Some(project_root) => {
            ensure_studio_gitignore(project_root).ok()?;
            Some(build_clipboard_image_relative_path(task_id, file_name)?)
        }
        None => None,
    };
    std::fs::create_dir_all(&clipboard_dir).ok()?;
    let file_path = clipboard_dir.join(file_name);
    std::fs::write(&file_path, png_bytes).ok()?;
    cleanup::prune_clipboard_dir(&clipboard_dir, SystemTime::now());
    Some(ClipboardImageResult {
        has_image: true,
        file_path: Some(file_path.to_string_lossy().into_owned()),
        relative_path,
    })
}

fn normalized_home_root(studio_home: &Path) -> Option<PathBuf> {
    (!studio_home.as_os_str().is_empty()).then(|| normalize_lexically(&absolutize(studio_home)))
}

fn legacy_project_root<'a>(
    storage_dir: &'a Path,
    task_id: &str,
    studio_home: &Path,
) -> Option<&'a Path> {
    if storage_dir.file_name().and_then(|name| name.to_str()) != Some(task_id) {
        return None;
    }
    let tasks_dir = storage_dir.parent()?;
    if tasks_dir.file_name().and_then(|name| name.to_str()) != Some("tasks") {
        return None;
    }
    let studio_dir = tasks_dir.parent()?;
    if studio_dir.file_name().and_then(|name| name.to_str()) != Some(".agent-studio") {
        return None;
    }
    // Stable's default home (`~/.agent-studio`) and custom homes ending in `.agent-studio` are
    // centralized storage, not a repository checkout.
    if normalized_home_root(studio_home).as_deref() == Some(studio_dir) {
        return None;
    }
    let project_root = studio_dir.parent()?;
    // A filesystem root never counts as a project root (mirrors Node `${resolvedRoot}${sep}`).
    project_root.parent().is_some().then_some(project_root)
}

// Byte-preserving update: existing non-UTF-8 bytes are never rewritten, only `*\n` is appended.
pub fn ensure_studio_gitignore(project_root_dir: &Path) -> std::io::Result<()> {
    let studio_dir = project_root_dir.join(".agent-studio");
    std::fs::create_dir_all(&studio_dir)?;
    let gitignore_path = studio_dir.join(".gitignore");
    let existing = match std::fs::read(&gitignore_path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(error) => return Err(error),
    };
    if has_ignore_all_line(&existing) {
        return Ok(());
    }
    let mut next = existing;
    if !next.is_empty() && !next.ends_with(b"\n") {
        next.push(b'\n');
    }
    next.extend_from_slice(b"*\n");
    std::fs::write(&gitignore_path, next)
}

fn has_ignore_all_line(bytes: &[u8]) -> bool {
    let body = bytes.strip_prefix(UTF8_BOM).unwrap_or(bytes);
    body.split(|byte| *byte == b'\n')
        .any(|line| line.trim_ascii() == b"*")
}

pub fn read_managed_clipboard_image_preview(
    file_path: Option<&str>,
    temp_dir: &Path,
    studio_home: &Path,
    max_bytes: u64,
) -> ClipboardImagePreview {
    let data_url = file_path
        .filter(|path| is_managed_clipboard_image_path(path, temp_dir, studio_home))
        .and_then(|path| {
            read_bounded_regular_file(&normalize_lexically(Path::new(path)), max_bytes)
        })
        .map(|bytes| format!("data:image/png;base64,{}", encode_base64(&bytes)));
    ClipboardImagePreview { data_url }
}

fn read_bounded_regular_file(target: &Path, max_bytes: u64) -> Option<Vec<u8>> {
    let link_meta = std::fs::symlink_metadata(target).ok()?;
    if !link_meta.file_type().is_file() || link_meta.file_type().is_symlink() {
        return None;
    }
    let file = std::fs::File::open(target).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() == 0 || meta.len() > max_bytes {
        return None;
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.take(max_bytes.saturating_add(1))
        .read_to_end(&mut bytes)
        .ok()?;
    if bytes.is_empty() || bytes.len() as u64 > max_bytes {
        return None;
    }
    Some(bytes)
}

pub fn schedule_unused_clipboard_image_cleanup(
    file_path: Option<&str>,
    temp_dir: &Path,
    studio_home: &Path,
    delay: Duration,
) -> bool {
    let Some(path) =
        file_path.filter(|path| is_managed_clipboard_image_path(path, temp_dir, studio_home))
    else {
        return false;
    };
    cleanup::schedule_delayed_delete(normalize_lexically(Path::new(path)), delay);
    true
}

// Purely lexical check (no symlink resolution), matching `isManagedClipboardImagePath`: allows the
// temp paste dir, `<studio_home>/tasks/<safe_id>/clipboard` for the current preset (Stable, Beta, or
// custom `AGENT_STUDIO_HOME`), and legacy `<any_root>/.agent-studio/tasks/<safe_id>/clipboard`.
pub fn is_managed_clipboard_image_path(
    file_path: &str,
    temp_dir: &Path,
    studio_home: &Path,
) -> bool {
    let path = Path::new(file_path);
    if !path.is_absolute() {
        return false;
    }
    let resolved = normalize_lexically(path);
    let Some(name) = resolved.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    if !is_managed_png_name(name) {
        return false;
    }
    let Some(clipboard_dir) = resolved.parent() else {
        return false;
    };
    let temp_clipboard = normalize_lexically(&absolutize(temp_dir).join(CLIPBOARD_TEMP_SUBDIR));
    if clipboard_dir == temp_clipboard {
        return true;
    }
    if clipboard_dir.file_name().and_then(|name| name.to_str()) != Some("clipboard") {
        return false;
    }
    let Some(task_dir) = clipboard_dir.parent() else {
        return false;
    };
    let task_id = task_dir.file_name().and_then(|name| name.to_str());
    if sanitize_clipboard_task_id(task_id).is_none() {
        return false;
    }
    let Some(tasks_dir) = task_dir.parent() else {
        return false;
    };
    if tasks_dir.file_name().and_then(|name| name.to_str()) != Some("tasks") {
        return false;
    }
    let Some(storage_root) = tasks_dir.parent() else {
        return false;
    };
    let home_root = normalized_home_root(studio_home);
    Some(storage_root) == home_root.as_deref()
        || storage_root.file_name().and_then(|name| name.to_str()) == Some(".agent-studio")
}

pub fn sanitize_clipboard_task_id(raw: Option<&str>) -> Option<String> {
    let trimmed = crate::node_runtime::trim_js_whitespace(raw?);
    let bytes = trimmed.as_bytes();
    let valid = !bytes.is_empty()
        && bytes.len() <= 80
        && bytes[0].is_ascii_alphanumeric()
        && bytes[1..]
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'_' || *byte == b'-');
    valid.then(|| trimmed.to_string())
}

pub fn is_managed_png_name(name: &str) -> bool {
    let Some(stem) = name.strip_suffix(".png") else {
        return false;
    };
    let bytes = stem.as_bytes();
    bytes.len() >= 8 + 1 + 6 + 1 + 4
        && bytes.len() <= 8 + 1 + 6 + 1 + 16
        && bytes[0..8].iter().all(u8::is_ascii_digit)
        && bytes[8] == b'-'
        && bytes[9..15].iter().all(u8::is_ascii_digit)
        && bytes[15] == b'-'
        && bytes[16..]
            .iter()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
}

pub fn build_clipboard_image_file_name(now: OffsetDateTime) -> String {
    let format = format_description!("[year][month][day]-[hour][minute][second]");
    let stamp = now
        .format(&format)
        .unwrap_or_else(|_| "19700101-000000".to_string());
    format!("{stamp}-{}.png", random_hex_8())
}

pub fn build_clipboard_image_relative_path(task_id: &str, file_name: &str) -> Option<String> {
    let safe_id = sanitize_clipboard_task_id(Some(task_id))?;
    if !is_managed_png_name(file_name) {
        return None;
    }
    Some(format!(
        ".agent-studio/tasks/{safe_id}/clipboard/{file_name}"
    ))
}

#[cfg(test)]
mod tests;
