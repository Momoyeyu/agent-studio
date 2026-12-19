use std::sync::Arc;

use tauri::{AppHandle, Emitter, Manager, Wry};

use crate::kernel_proc::KernelManager;
use crate::quit::QuitState;
use crate::release_channel::ReleaseIdentity;
use crate::window::MAIN_WINDOW_LABEL;

pub const OPEN_SETTINGS_EVENT: &str = "host://open-settings";
const MENU_OPEN_SETTINGS: &str = "menu:open-settings";
const MENU_QUIT: &str = "menu:quit";
const MENU_TOGGLE_DEVTOOLS: &str = "menu:toggle-devtools";

#[cfg(target_os = "macos")]
pub fn install(
    app: &AppHandle<Wry>,
    identity: &ReleaseIdentity,
    is_dev: bool,
) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};

    let settings = MenuItem::with_id(app, MENU_OPEN_SETTINGS, "设置…", true, Some("CmdOrCtrl+,"))?;
    // Custom Quit item: the native `terminate:` selector bypasses `RunEvent::ExitRequested`.
    let quit = MenuItem::with_id(
        app,
        MENU_QUIT,
        format!("Quit {}", identity.app_name),
        true,
        Some("Cmd+Q"),
    )?;
    let app_menu = Submenu::with_items(
        app,
        identity.app_name,
        true,
        &[
            &PredefinedMenuItem::about(app, None, None)?,
            &PredefinedMenuItem::separator(app)?,
            &settings,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, None)?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &quit,
        ],
    )?;
    let edit_menu = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;
    let fullscreen = PredefinedMenuItem::fullscreen(app, None)?;
    let view_menu = if is_dev {
        let devtools = MenuItem::with_id(
            app,
            MENU_TOGGLE_DEVTOOLS,
            "Toggle Developer Tools",
            true,
            Some("CmdOrCtrl+Alt+I"),
        )?;
        let separator = PredefinedMenuItem::separator(app)?;
        Submenu::with_items(app, "View", true, &[&devtools, &separator, &fullscreen])?
    } else {
        Submenu::with_items(app, "View", true, &[&fullscreen])?
    };
    let window_menu = Submenu::with_items(
        app,
        "Window",
        true,
        &[
            &PredefinedMenuItem::minimize(app, None)?,
            &PredefinedMenuItem::zoom(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::bring_all_to_front(app, None)?,
        ],
    )?;
    let menu = Menu::with_items(app, &[&app_menu, &edit_menu, &view_menu, &window_menu])?;
    app.set_menu(menu)?;
    Ok(())
}

#[cfg(not(target_os = "macos"))]
pub fn install(
    _app: &AppHandle<Wry>,
    _identity: &ReleaseIdentity,
    _is_dev: bool,
) -> tauri::Result<()> {
    Ok(())
}

pub fn handle_event(
    app: &AppHandle<Wry>,
    id: &str,
    kernel: &Arc<KernelManager>,
    quit: &Arc<QuitState>,
) {
    match id {
        MENU_OPEN_SETTINGS => {
            if quit.has_started() {
                return;
            }
            // Red-button close hides the window on macOS; bring it back before toggling settings.
            let hidden = app
                .get_webview_window(MAIN_WINDOW_LABEL)
                .is_none_or(|window| !window.is_visible().unwrap_or(true));
            if hidden {
                crate::window::reopen_or_focus(app);
            }
            let _ = app.emit_to(MAIN_WINDOW_LABEL, OPEN_SETTINGS_EVENT, ());
        }
        MENU_QUIT => quit.request_quit(app, kernel),
        MENU_TOGGLE_DEVTOOLS =>
        {
            #[cfg(any(debug_assertions, feature = "devtools"))]
            if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                if window.is_devtools_open() {
                    window.close_devtools();
                } else {
                    window.open_devtools();
                }
            }
        }
        _ => {}
    }
}
