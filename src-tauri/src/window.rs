use std::io::{Error, ErrorKind};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Manager, WebviewWindowBuilder, Wry};

use crate::release_channel::ReleaseIdentity;

pub const MAIN_WINDOW_LABEL: &str = "main";

pub fn create_main(app: &AppHandle<Wry>, identity: &ReleaseIdentity) -> tauri::Result<()> {
    let Some(config) = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == MAIN_WINDOW_LABEL)
    else {
        return Err(Error::new(ErrorKind::NotFound, "main window config missing").into());
    };
    let shown = Arc::new(AtomicBool::new(false));
    let window = WebviewWindowBuilder::from_config(app, config)?
        .on_page_load(move |window, payload| {
            if payload.event() == PageLoadEvent::Finished && !shown.swap(true, Ordering::SeqCst) {
                let _ = window.show();
                let _ = window.set_focus();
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

pub fn reopen_or_focus(app: &AppHandle<Wry>) {
    if app.get_webview_window(MAIN_WINDOW_LABEL).is_some() {
        focus_main(app);
        return;
    }
    if let Some(identity) = app.try_state::<ReleaseIdentity>() {
        let _ = create_main(app, &identity);
    }
}
