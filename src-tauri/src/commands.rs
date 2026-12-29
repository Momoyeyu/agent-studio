use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use serde::Serialize;
use tauri::{AppHandle, Manager, State, WebviewWindow, Wry};
use tauri_plugin_dialog::DialogExt;

use crate::badge::{BadgePresentationInput, BadgePresenter};
use crate::clipboard::{
    self, ClipboardImagePreview, ClipboardImageResult, CLIPBOARD_PREVIEW_MAX_BYTES,
    CLIPBOARD_RELEASE_DELAY,
};
use crate::external_url::{
    classify_external_url, file_url_to_local_path, is_executable_file_path, ExternalUrlTarget,
};
use crate::kernel_proc::{KernelBootConfig, KernelError, KernelInfo, KernelManager};
use crate::notify::{self, ClickQueue};
use crate::release_channel::{build_app_info, AppInfo, ReleaseIdentity};
use crate::voice::{VoiceError, VoiceManager, VoiceStartResult, VoiceStateEvent, VoiceTranscript};
use crate::window::MAIN_WINDOW_LABEL;

const DEFAULT_PICK_DIRECTORY_TITLE: &str = "Choose project directory";
static PICK_DIRECTORY_OPEN: AtomicBool = AtomicBool::new(false);

struct PickDirectoryGuard;

impl PickDirectoryGuard {
    fn acquire() -> Option<Self> {
        // Must stay lazy: `then_some(Self)` drops the temporary guard when already open and clears the flag.
        (!PICK_DIRECTORY_OPEN.swap(true, Ordering::SeqCst)).then(|| Self)
    }
}

impl Drop for PickDirectoryGuard {
    fn drop(&mut self) {
        PICK_DIRECTORY_OPEN.store(false, Ordering::SeqCst);
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PickDirectoryResult {
    pub canceled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

fn is_main_window(webview: &WebviewWindow<Wry>) -> bool {
    webview.label() == MAIN_WINDOW_LABEL
}

#[tauri::command]
pub async fn host_get_kernel_info(
    webview: WebviewWindow<Wry>,
    kernel: State<'_, Arc<KernelManager>>,
) -> Result<KernelInfo, KernelError> {
    if !is_main_window(&webview) {
        return Err(KernelError::internal("Untrusted IPC sender"));
    }
    if let Some(result) = kernel.cached_result() {
        return result;
    }
    let kernel = Arc::clone(&kernel);
    tauri::async_runtime::spawn_blocking(move || kernel.kernel_info())
        .await
        .map_err(|error| KernelError::internal(format!("Kernel boot task failed: {error}")))?
}

#[tauri::command]
pub async fn host_retry_kernel_boot(
    webview: WebviewWindow<Wry>,
    app: AppHandle<Wry>,
    identity: State<'_, ReleaseIdentity>,
    kernel: State<'_, Arc<KernelManager>>,
) -> Result<KernelInfo, KernelError> {
    if !is_main_window(&webview) {
        return Err(KernelError::internal("Untrusted IPC sender"));
    }
    let resource_dir = app
        .path()
        .resource_dir()
        .ok()
        .map(crate::process_util::simplify_verbatim_path);
    let config = KernelBootConfig::from_identity(&identity, resource_dir.as_deref());
    let kernel = Arc::clone(&kernel);
    tauri::async_runtime::spawn_blocking(move || kernel.retry_boot(config))
        .await
        .map_err(|error| KernelError::internal(format!("Kernel retry task failed: {error}")))?
}

#[tauri::command]
pub fn host_get_app_info(
    webview: WebviewWindow<Wry>,
    app: AppHandle<Wry>,
    identity: State<'_, ReleaseIdentity>,
) -> Result<AppInfo, String> {
    if !is_main_window(&webview) {
        return Err("Untrusted IPC sender".to_string());
    }
    Ok(build_app_info(
        &identity,
        &app.package_info().version.to_string(),
    ))
}

#[tauri::command]
pub async fn host_pick_directory(
    webview: WebviewWindow<Wry>,
    app: AppHandle<Wry>,
    title: Option<String>,
    default_path: Option<String>,
) -> PickDirectoryResult {
    if !is_main_window(&webview) {
        return PickDirectoryResult {
            canceled: true,
            path: None,
        };
    }
    let Some(_single_flight) = PickDirectoryGuard::acquire() else {
        return PickDirectoryResult {
            canceled: true,
            path: None,
        };
    };
    let mut builder = app
        .dialog()
        .file()
        .set_title(title.unwrap_or_else(|| DEFAULT_PICK_DIRECTORY_TITLE.to_string()))
        .set_can_create_directories(true);
    if let Some(dir) = default_path.filter(|dir| !dir.is_empty()) {
        builder = builder.set_directory(dir);
    }
    // Attaching a macOS sheet to a hidden window (red-button hide) would leave it invisible.
    let main = app.get_webview_window(MAIN_WINDOW_LABEL);
    if let Some(window) = main
        .as_ref()
        .filter(|window| window.is_visible().unwrap_or(false))
    {
        builder = builder.set_parent(window);
    }
    let (sender, mut receiver) = tauri::async_runtime::channel(1);
    builder.pick_folder(move |folder| {
        let _ = sender.try_send(folder);
    });
    let path = receiver
        .recv()
        .await
        .flatten()
        .and_then(|folder| folder.into_path().ok())
        .map(|path| path.to_string_lossy().into_owned());
    PickDirectoryResult {
        canceled: path.is_none(),
        path,
    }
}

#[tauri::command]
pub async fn host_open_path(webview: WebviewWindow<Wry>, path: String) -> String {
    if !is_main_window(&webview) {
        return "Untrusted IPC sender".to_string();
    }
    match tauri::async_runtime::spawn_blocking(move || {
        tauri_plugin_opener::open_path(path, None::<&str>)
    })
    .await
    {
        Ok(Ok(())) => String::new(),
        Ok(Err(error)) => error.to_string(),
        Err(error) => error.to_string(),
    }
}

#[tauri::command]
pub async fn host_open_external(
    webview: WebviewWindow<Wry>,
    url: Option<serde_json::Value>,
) -> bool {
    if !is_main_window(&webview) {
        return false;
    }
    let Some(target) = url
        .as_ref()
        .and_then(serde_json::Value::as_str)
        .and_then(classify_external_url)
    else {
        return false;
    };
    tauri::async_runtime::spawn_blocking(move || match target {
        ExternalUrlTarget::External(href) => {
            tauri_plugin_opener::open_url(href, None::<&str>).is_ok()
        }
        ExternalUrlTarget::File(href) => {
            let Some(local_path) = file_url_to_local_path(&href) else {
                return false;
            };
            if is_executable_file_path(&local_path.to_string_lossy()) {
                tauri_plugin_opener::reveal_item_in_dir(&local_path).is_ok()
            } else {
                tauri_plugin_opener::open_path(&local_path, None::<&str>).is_ok()
            }
        }
    })
    .await
    .unwrap_or(false)
}

#[tauri::command]
pub async fn host_read_clipboard_image(
    webview: WebviewWindow<Wry>,
    kernel: State<'_, Arc<KernelManager>>,
    identity: State<'_, ReleaseIdentity>,
    task_id: Option<serde_json::Value>,
) -> Result<ClipboardImageResult, String> {
    if !is_main_window(&webview) {
        return Err("Untrusted IPC sender".to_string());
    }
    let task_id = task_id
        .as_ref()
        .and_then(serde_json::Value::as_str)
        .map(str::to_string);
    let kernel = Arc::clone(&kernel);
    let identity = identity.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        clipboard::read_clipboard_image(&kernel, &identity, task_id.as_deref())
    })
    .await
    .map_err(|error| format!("Clipboard task failed: {error}"))?
}

#[tauri::command]
pub async fn host_read_clipboard_text(webview: WebviewWindow<Wry>) -> String {
    if !is_main_window(&webview) {
        return String::new();
    }
    tauri::async_runtime::spawn_blocking(clipboard::read_clipboard_text)
        .await
        .unwrap_or_default()
}

#[tauri::command]
pub async fn host_preview_clipboard_image(
    webview: WebviewWindow<Wry>,
    app: AppHandle<Wry>,
    file_path: Option<serde_json::Value>,
) -> ClipboardImagePreview {
    if !is_main_window(&webview) {
        return ClipboardImagePreview { data_url: None };
    }
    let file_path = file_path
        .as_ref()
        .and_then(serde_json::Value::as_str)
        .map(str::to_string);
    let studio_home = app.state::<ReleaseIdentity>().resolve_studio_home();
    tauri::async_runtime::spawn_blocking(move || {
        clipboard::read_managed_clipboard_image_preview(
            file_path.as_deref(),
            &std::env::temp_dir(),
            &studio_home,
            CLIPBOARD_PREVIEW_MAX_BYTES,
        )
    })
    .await
    .unwrap_or(ClipboardImagePreview { data_url: None })
}

#[tauri::command]
pub fn host_release_clipboard_image(
    webview: WebviewWindow<Wry>,
    identity: State<'_, ReleaseIdentity>,
    file_path: Option<serde_json::Value>,
) -> bool {
    if !is_main_window(&webview) {
        return false;
    }
    clipboard::schedule_unused_clipboard_image_cleanup(
        file_path.as_ref().and_then(serde_json::Value::as_str),
        &std::env::temp_dir(),
        &identity.resolve_studio_home(),
        CLIPBOARD_RELEASE_DELAY,
    )
}

#[tauri::command]
pub fn host_show_notification(
    webview: WebviewWindow<Wry>,
    app: AppHandle<Wry>,
    clicks: State<'_, Arc<ClickQueue>>,
    batch_id: String,
    title: String,
    body: String,
    payload: Option<serde_json::Value>,
) {
    if !is_main_window(&webview) {
        return;
    }
    let payload = notify::NotificationNavigatePayload::from_value(payload.as_ref());
    notify::show(&app, &clicks, &batch_id, &title, &body, payload);
}

// Flat 5-key `BadgePresentation` invoke contract (`04-native-commands.json:283-297`) plus 3 injected args.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn host_present_badge(
    webview: WebviewWindow<Wry>,
    app: AppHandle<Wry>,
    presenter: State<'_, BadgePresenter>,
    badge_count: i64,
    badge_text: String,
    title: String,
    bounce: bool,
    flash: Option<bool>,
) {
    if !is_main_window(&webview) {
        return;
    }
    presenter.apply(
        &app,
        &BadgePresentationInput {
            badge_count,
            badge_text,
            title,
            bounce,
            flash,
        },
    );
}

#[tauri::command]
pub fn host_sync_theme(
    webview: WebviewWindow<Wry>,
    app: AppHandle<Wry>,
    theme: Option<serde_json::Value>,
) {
    if !is_main_window(&webview) {
        return;
    }
    #[cfg(windows)]
    {
        let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
            return;
        };
        let is_light = theme.as_ref().and_then(serde_json::Value::as_str) == Some("light");
        let (native, background) = if is_light {
            (
                tauri::Theme::Light,
                tauri::window::Color(0xff, 0xff, 0xff, 0xff),
            )
        } else {
            (
                tauri::Theme::Dark,
                tauri::window::Color(0x11, 0x12, 0x15, 0xff),
            )
        };
        let _ = window.set_theme(Some(native));
        let _ = window.set_background_color(Some(background));
    }
    #[cfg(not(windows))]
    let _ = (app, theme);
}

#[tauri::command]
pub fn host_window_minimize(webview: WebviewWindow<Wry>) {
    if is_main_window(&webview) {
        let _ = webview.minimize();
    }
}

#[tauri::command]
pub fn host_window_toggle_maximize(webview: WebviewWindow<Wry>) {
    if !is_main_window(&webview) {
        return;
    }
    if webview.is_maximized().unwrap_or(false) {
        let _ = webview.unmaximize();
    } else {
        let _ = webview.maximize();
    }
}

// Routes through `WindowEvent::CloseRequested`, so macOS keeps its hide-in-Dock behavior and
// Windows/Linux close the last window into the graceful quit flow.
#[tauri::command]
pub fn host_window_close(webview: WebviewWindow<Wry>) {
    if is_main_window(&webview) {
        let _ = webview.close();
    }
}

#[tauri::command]
pub async fn host_get_notification_permission(
    webview: WebviewWindow<Wry>,
    app: AppHandle<Wry>,
) -> String {
    if !is_main_window(&webview) {
        return "default".to_string();
    }
    tauri::async_runtime::spawn_blocking(move || notify::permission(&app))
        .await
        .unwrap_or("default")
        .to_string()
}

#[tauri::command]
pub async fn host_request_notification_permission(
    webview: WebviewWindow<Wry>,
    app: AppHandle<Wry>,
) -> String {
    if !is_main_window(&webview) {
        return "default".to_string();
    }
    tauri::async_runtime::spawn_blocking(move || notify::request_permission(&app))
        .await
        .unwrap_or("default")
        .to_string()
}

#[tauri::command]
pub fn host_voice_get_state(
    webview: WebviewWindow<Wry>,
    voice: State<'_, Arc<VoiceManager>>,
) -> Result<VoiceStateEvent, VoiceError> {
    if !is_main_window(&webview) {
        return Err(VoiceError::engine_failed("Untrusted IPC sender"));
    }
    Ok(voice.state())
}

#[tauri::command]
pub async fn host_voice_start(
    webview: WebviewWindow<Wry>,
    voice: State<'_, Arc<VoiceManager>>,
) -> Result<VoiceStartResult, VoiceError> {
    if !is_main_window(&webview) {
        return Err(VoiceError::engine_failed("Untrusted IPC sender"));
    }
    let voice = Arc::clone(&voice);
    tauri::async_runtime::spawn_blocking(move || voice.start())
        .await
        .map_err(|error| VoiceError::engine_failed(format!("Voice start task failed: {error}")))?
}

#[tauri::command]
pub async fn host_voice_stop(
    webview: WebviewWindow<Wry>,
    voice: State<'_, Arc<VoiceManager>>,
    session_id: String,
) -> Result<VoiceTranscript, VoiceError> {
    if !is_main_window(&webview) {
        return Err(VoiceError::engine_failed("Untrusted IPC sender"));
    }
    let voice = Arc::clone(&voice);
    tauri::async_runtime::spawn_blocking(move || voice.stop(&session_id))
        .await
        .map_err(|error| VoiceError::engine_failed(format!("Voice stop task failed: {error}")))?
}

#[tauri::command]
pub async fn host_voice_cancel(
    webview: WebviewWindow<Wry>,
    voice: State<'_, Arc<VoiceManager>>,
    session_id: String,
) -> Result<(), VoiceError> {
    if !is_main_window(&webview) {
        return Err(VoiceError::engine_failed("Untrusted IPC sender"));
    }
    // Stopping the capture may join a running offline decode.
    let voice = Arc::clone(&voice);
    tauri::async_runtime::spawn_blocking(move || voice.cancel(&session_id))
        .await
        .map_err(|error| VoiceError::engine_failed(format!("Voice cancel task failed: {error}")))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pick_directory_result_omits_path_when_canceled() {
        let canceled = serde_json::to_value(PickDirectoryResult {
            canceled: true,
            path: None,
        })
        .expect("json");
        assert_eq!(canceled, serde_json::json!({ "canceled": true }));
        let picked = serde_json::to_value(PickDirectoryResult {
            canceled: false,
            path: Some("/repo".into()),
        })
        .expect("json");
        assert_eq!(
            picked,
            serde_json::json!({ "canceled": false, "path": "/repo" })
        );
    }

    #[test]
    fn pick_directory_guard_admits_only_one_of_three_concurrent_acquires() {
        assert!(!PICK_DIRECTORY_OPEN.load(Ordering::SeqCst));
        let first = PickDirectoryGuard::acquire();
        assert!(first.is_some());
        // Rejected acquires must not clear the flag held by `first`.
        assert!(PickDirectoryGuard::acquire().is_none());
        assert!(PickDirectoryGuard::acquire().is_none());
        assert!(PICK_DIRECTORY_OPEN.load(Ordering::SeqCst));
        drop(first);
        assert!(!PICK_DIRECTORY_OPEN.load(Ordering::SeqCst));

        let start = Arc::new(std::sync::Barrier::new(3));
        let release = Arc::new(std::sync::Barrier::new(3));
        let acquired = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let handles: Vec<_> = (0..3)
            .map(|_| {
                let start = Arc::clone(&start);
                let release = Arc::clone(&release);
                let acquired = Arc::clone(&acquired);
                std::thread::spawn(move || {
                    start.wait();
                    let guard = PickDirectoryGuard::acquire();
                    if guard.is_some() {
                        acquired.fetch_add(1, Ordering::SeqCst);
                    }
                    release.wait();
                    drop(guard);
                })
            })
            .collect();
        for handle in handles {
            handle.join().expect("worker thread");
        }
        assert_eq!(acquired.load(Ordering::SeqCst), 1);
        assert!(!PICK_DIRECTORY_OPEN.load(Ordering::SeqCst));
        assert!(PickDirectoryGuard::acquire().is_some());
    }
}
