use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Manager, RunEvent, Window, WindowEvent, Wry};

use crate::kernel_proc::KernelManager;
use crate::voice::VoiceManager;
#[cfg(target_os = "macos")]
use crate::window;

pub const QUIT_BUDGET: Duration = Duration::from_millis(11_000);
const STOP_BUDGET_RESERVE: Duration = Duration::from_millis(250);
const LAST_RESORT_STOP_BUDGET: Duration = Duration::from_millis(3_000);
const HARD_EXIT_GRACE: Duration = Duration::from_millis(250);

static QUITTING: AtomicBool = AtomicBool::new(false);

pub fn is_quitting() -> bool {
    QUITTING.load(Ordering::SeqCst)
}

fn release_microphone(app: &AppHandle<Wry>) {
    if let Some(voice) = app.try_state::<Arc<VoiceManager>>() {
        voice.shutdown();
    }
}

#[cfg(target_os = "macos")]
fn cancel_microphone_for_hide(app: &AppHandle<Wry>) {
    let Some(voice) = app.try_state::<Arc<VoiceManager>>() else {
        return;
    };
    let voice = Arc::clone(&voice);
    tauri::async_runtime::spawn_blocking(move || voice.cancel_active());
}

#[derive(Default)]
pub struct QuitState {
    started: AtomicBool,
}

impl QuitState {
    pub fn has_started(&self) -> bool {
        self.started.load(Ordering::SeqCst)
    }

    pub fn request_quit(self: &Arc<Self>, app: &AppHandle<Wry>, kernel: &Arc<KernelManager>) {
        if self.started.swap(true, Ordering::SeqCst) {
            return;
        }
        QUITTING.store(true, Ordering::SeqCst);
        release_microphone(app);
        let watchdog_app = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(QUIT_BUDGET);
            watchdog_app.exit(0);
            std::thread::sleep(HARD_EXIT_GRACE);
            std::process::exit(0);
        });
        let worker_app = app.clone();
        let worker_kernel = Arc::clone(kernel);
        std::thread::spawn(move || {
            let deadline = Instant::now() + QUIT_BUDGET.saturating_sub(STOP_BUDGET_RESERVE);
            worker_kernel.stop(deadline);
            worker_app.exit(0);
        });
    }
}

pub fn handle_run_event(
    app: &AppHandle<Wry>,
    event: RunEvent,
    kernel: &Arc<KernelManager>,
    quit: &Arc<QuitState>,
) {
    match event {
        RunEvent::ExitRequested { api, code, .. } => {
            if code.is_some() {
                return;
            }
            api.prevent_exit();
            quit.request_quit(app, kernel);
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } if !quit.has_started() => {
            window::reopen_or_focus(app);
        }
        RunEvent::Exit if !quit.has_started() => {
            QUITTING.store(true, Ordering::SeqCst);
            release_microphone(app);
            kernel.stop(Instant::now() + LAST_RESORT_STOP_BUDGET);
        }
        _ => {}
    }
}

#[cfg(target_os = "macos")]
pub fn handle_window_event(window: &Window<Wry>, event: &WindowEvent) {
    if let WindowEvent::CloseRequested { api, .. } = event {
        cancel_microphone_for_hide(window.app_handle());
        api.prevent_close();
        let _ = window.hide();
    }
}

#[cfg(not(target_os = "macos"))]
pub fn handle_window_event(window: &Window<Wry>, event: &WindowEvent) {
    if let WindowEvent::CloseRequested { .. } = event {
        release_microphone(window.app_handle());
    }
}
