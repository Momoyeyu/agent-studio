use std::io::{Error, ErrorKind};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Manager, WebviewWindowBuilder, Wry};

use crate::badge::BadgePresenter;
use crate::navigation::{self, NavigationPolicy};
use crate::notify::{self, ClickQueue};
use crate::release_channel::ReleaseIdentity;
use crate::window_state::WindowFocusState;

pub const MAIN_WINDOW_LABEL: &str = "main";

// Must run on the main thread (`setup()` or via `run_on_main_thread`), which serializes
// check-then-create against `RunEvent::Reopen`, single-instance callbacks, and notification clicks
// without holding any lock across the blocking `WebviewWindowBuilder::build()`.
pub fn create_main(app: &AppHandle<Wry>, identity: &ReleaseIdentity) -> tauri::Result<()> {
    if app.get_webview_window(MAIN_WINDOW_LABEL).is_some() {
        return Ok(());
    }
    let Some(config) = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == MAIN_WINDOW_LABEL)
    else {
        return Err(Error::new(ErrorKind::NotFound, "main window config missing").into());
    };
    if let Some(focus) = app.try_state::<WindowFocusState>() {
        focus.reset();
    }
    if let Some(badge) = app.try_state::<BadgePresenter>() {
        badge.reset();
    }
    let click_queue = app
        .try_state::<Arc<ClickQueue>>()
        .map(|state| Arc::clone(&state));
    if let Some(queue) = click_queue.as_ref() {
        notify::on_page_load_started(queue);
    }
    let policy =
        NavigationPolicy::current(app.config().build.dev_url.as_ref(), config.use_https_scheme);
    let shown = Arc::new(AtomicBool::new(false));
    // Disable WebView2 browser accelerator keys (Ctrl+R/F5/Ctrl+P/zoom) so they reach xterm and
    // the renderer's production refresh guard instead of reloading the WebView. No-op elsewhere.
    let builder = WebviewWindowBuilder::from_config(app, config)?.browser_accelerator_keys(false);
    // Windows uses a frameless window with renderer-drawn caption buttons (140px inset); macOS
    // keeps native decorations required by `trafficLightPosition`.
    #[cfg(windows)]
    let builder = builder.decorations(false);
    let window = builder
        .on_navigation(move |url| navigation::guard_navigation(url, &policy))
        .on_new_window(|url, _features| navigation::guard_new_window(&url))
        .on_page_load(move |window, payload| match payload.event() {
            PageLoadEvent::Started => {
                if let Some(queue) = click_queue.as_ref() {
                    notify::on_page_load_started(queue);
                }
            }
            PageLoadEvent::Finished => {
                if !shown.swap(true, Ordering::SeqCst) {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
                if let Some(queue) = click_queue.as_ref() {
                    notify::on_page_load_finished(window.app_handle(), queue);
                }
            }
        })
        .build()?;
    let _ = window.set_title(identity.app_name);
    Ok(())
}

pub fn focus_main(app: &AppHandle<Wry>) {
    let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) else {
        return;
    };
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

// Returns `true` when the main window exists now; `false` when creation was scheduled on the main
// thread (or skipped because the app is quitting).
pub fn reopen_or_focus(app: &AppHandle<Wry>) -> bool {
    if crate::quit::is_quitting() {
        return false;
    }
    if app.get_webview_window(MAIN_WINDOW_LABEL).is_some() {
        focus_main(app);
        return true;
    }
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if crate::quit::is_quitting() || handle.get_webview_window(MAIN_WINDOW_LABEL).is_some() {
            return;
        }
        if let Some(identity) = handle.try_state::<ReleaseIdentity>() {
            let _ = create_main(&handle, &identity);
        }
    });
    false
}
