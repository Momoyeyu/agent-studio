pub mod badge;
pub mod clipboard;
pub mod commands;
pub mod env_sanitize;
pub mod external_url;
pub mod kernel_proc;
pub mod legacy_cleanup;
pub mod menu;
pub mod navigation;
pub mod node_runtime;
pub mod notify;
pub mod process_util;
pub mod quit;
pub mod release_channel;
pub mod voice;
pub mod window;

#[cfg(any(debug_assertions, feature = "kernel-smoke"))]
use std::io::Write;
use std::sync::Arc;
#[cfg(any(debug_assertions, feature = "kernel-smoke"))]
use std::time::Duration;

use tauri::{Emitter, Manager};

use badge::BadgePresenter;
use kernel_proc::{
    KernelBootConfig, KernelEvent, KernelManager, KERNEL_ERROR_EVENT, KERNEL_RESTARTED_EVENT,
};
use notify::ClickQueue;
use quit::QuitState;
use release_channel::ReleaseIdentity;
use voice::{VoiceManager, VOICE_STATE_EVENT};

pub fn run() {
    #[cfg(not(debug_assertions))]
    if tauri::is_dev() {
        eprintln!(
            "release builds must be produced with `tauri build` so the bundled renderer is embedded"
        );
        std::process::exit(1);
    }
    let identity = ReleaseIdentity::current();
    let kernel = Arc::new(KernelManager::new());
    let voice = Arc::new(VoiceManager::default());
    let quit_state = Arc::new(QuitState::default());
    let click_queue = Arc::new(ClickQueue::default());
    let setup_kernel = Arc::clone(&kernel);
    let setup_voice = Arc::clone(&voice);
    let setup_identity = identity.clone();
    let setup_clicks = Arc::clone(&click_queue);
    let menu_kernel = Arc::clone(&kernel);
    let menu_quit = Arc::clone(&quit_state);
    let instance_quit = Arc::clone(&quit_state);
    let is_dev = tauri::is_dev();
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(
            move |app, _args, _cwd| {
                if !instance_quit.has_started() {
                    window::reopen_or_focus(app);
                }
            },
        ))
        .plugin(tauri_plugin_dialog::init())
        .plugin(
            tauri_plugin_opener::Builder::new()
                .open_js_links_on_click(false)
                .build(),
        )
        .plugin(tauri_plugin_notification::init())
        .manage(identity)
        .manage(Arc::clone(&kernel))
        .manage(voice)
        .manage(click_queue)
        .manage(BadgePresenter::default())
        .invoke_handler(tauri::generate_handler![
            commands::host_get_kernel_info,
            commands::host_retry_kernel_boot,
            commands::host_get_app_info,
            commands::host_pick_directory,
            commands::host_open_path,
            commands::host_open_external,
            commands::host_read_clipboard_image,
            commands::host_read_clipboard_text,
            commands::host_preview_clipboard_image,
            commands::host_release_clipboard_image,
            commands::host_show_notification,
            commands::host_present_badge,
            commands::host_sync_theme,
            commands::host_window_minimize,
            commands::host_window_toggle_maximize,
            commands::host_window_close,
            commands::host_get_notification_permission,
            commands::host_request_notification_permission,
            commands::host_voice_get_state,
            commands::host_voice_start,
            commands::host_voice_stop,
            commands::host_voice_cancel,
        ])
        .on_menu_event(move |app, event| {
            menu::handle_event(app, event.id().as_ref(), &menu_kernel, &menu_quit);
        })
        .on_window_event(quit::handle_window_event)
        .setup(move |app| {
            let handle = app.handle();
            menu::install(handle, &setup_identity, is_dev)?;
            // Register before the window exists so every notification shown later tracks clicks.
            notify::install(handle, Arc::clone(&setup_clicks));
            let resource_dir = handle
                .path()
                .resource_dir()
                .ok()
                .map(process_util::simplify_verbatim_path);
            setup_voice.set_resource_dir(resource_dir.clone());
            let voice_app = handle.clone();
            setup_voice.set_event_sink(Arc::new(move |event| {
                let _ = voice_app.emit_to(window::MAIN_WINDOW_LABEL, VOICE_STATE_EVENT, event);
            }));
            let event_app = handle.clone();
            setup_kernel.set_event_sink(Arc::new(move |event| match event {
                KernelEvent::Restarted => {
                    let _ =
                        event_app.emit_to(window::MAIN_WINDOW_LABEL, KERNEL_RESTARTED_EVENT, ());
                }
                KernelEvent::Error(error) => {
                    let _ = event_app.emit_to(window::MAIN_WINDOW_LABEL, KERNEL_ERROR_EVENT, error);
                }
            }));
            setup_kernel.start_boot(KernelBootConfig::from_identity(
                &setup_identity,
                resource_dir.as_deref(),
            ));
            window::create_main(handle, &setup_identity)?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build Agent Studio");
    app.run(move |handle, event| {
        quit::handle_run_event(handle, event, &kernel, &quit_state);
    });
}

// Headless smoke entry (`agent-studio --kernel-smoke`, debug or `kernel-smoke` feature only):
// boots the kernel without a GUI window, prints one ready JSON line per ready generation (with
// `restarted: true` after a G3 restart), and prints `studio-shell-error` on terminal failure.
#[cfg(any(debug_assertions, feature = "kernel-smoke"))]
fn write_smoke_line(line: &serde_json::Value) {
    let mut stdout = std::io::stdout().lock();
    let _ = writeln!(stdout, "{line}");
    let _ = stdout.flush();
}

#[cfg(any(debug_assertions, feature = "kernel-smoke"))]
pub fn run_kernel_smoke() -> i32 {
    let identity = ReleaseIdentity::current();
    let config = KernelBootConfig::from_identity(&identity, None);
    let channel = identity.channel.as_str();
    let manager = Arc::new(KernelManager::new());
    let weak_manager = Arc::downgrade(&manager);
    manager.set_event_sink(Arc::new(move |event| {
        let line = match event {
            KernelEvent::Restarted => {
                let Some(manager) = weak_manager.upgrade() else {
                    return;
                };
                let Some(info) = manager.ready_info() else {
                    return;
                };
                serde_json::json!({
                    "type": "studio-shell-ready",
                    "url": info.url,
                    "token": info.token,
                    "kernel_pid": manager.kernel_pid(),
                    "channel": channel,
                    "restarted": true,
                })
            }
            KernelEvent::Error(error) => serde_json::json!({
                "type": "studio-shell-error",
                "code": error.code,
                "message": error.message,
            }),
        };
        write_smoke_line(&line);
    }));
    manager.start_boot(config);
    match manager.kernel_info() {
        Ok(info) => {
            write_smoke_line(&serde_json::json!({
                "type": "studio-shell-ready",
                "url": info.url,
                "token": info.token,
                "kernel_pid": manager.kernel_pid(),
                "channel": channel,
            }));
            loop {
                std::thread::sleep(Duration::from_secs(3600));
            }
        }
        Err(error) => {
            let line = serde_json::json!({
                "type": "studio-shell-error",
                "code": error.code,
                "message": error.message,
            });
            eprintln!("{line}");
            1
        }
    }
}
