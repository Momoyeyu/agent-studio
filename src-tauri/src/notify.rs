use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Wry};
use tauri_plugin_notification::{NotificationExt, PermissionState};

use crate::window::{self, MAIN_WINDOW_LABEL};

pub const NOTIFICATION_NAVIGATE_EVENT: &str = "host://notification-navigate";
const MAX_PENDING_CLICKS: usize = 32;
// Grace period after `PageLoadEvent::Finished` so React mounts (StrictMode double-mount included)
// and registers `listen()` before clicks for a freshly loaded/recreated window are delivered.
const PAGE_SETTLE_DELAY: Duration = Duration::from_millis(400);

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationClickEvent {
    pub batch_id: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LoadPhase {
    Unloaded,
    Settling(u64),
    Loaded,
}

#[derive(Debug)]
struct QueueState {
    phase: LoadPhase,
    generation: u64,
    pending: Vec<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ClickDelivery {
    EmitNow,
    Queued,
}

// Generation-tracked readiness queue: clicks arriving before the page settles stay queued and are
// flushed in order only if no newer navigation/reload started in the meantime.
#[derive(Debug)]
pub struct ClickQueue {
    state: Mutex<QueueState>,
}

impl Default for ClickQueue {
    fn default() -> Self {
        Self {
            state: Mutex::new(QueueState {
                phase: LoadPhase::Unloaded,
                generation: 0,
                pending: Vec::new(),
            }),
        }
    }
}

impl ClickQueue {
    fn lock(&self) -> std::sync::MutexGuard<'_, QueueState> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn enqueue_or_emit(&self, batch_id: String) -> ClickDelivery {
        let mut state = self.lock();
        if state.phase == LoadPhase::Loaded {
            return ClickDelivery::EmitNow;
        }
        if state.pending.len() >= MAX_PENDING_CLICKS {
            state.pending.remove(0);
        }
        state.pending.push(batch_id);
        ClickDelivery::Queued
    }

    pub fn on_page_load_started(&self) {
        let mut state = self.lock();
        state.generation += 1;
        state.phase = LoadPhase::Unloaded;
    }

    // Returns the generation to settle, or `None` if the page is already settling/loaded for this load.
    pub fn on_page_load_finished(&self) -> Option<u64> {
        let mut state = self.lock();
        if state.phase != LoadPhase::Unloaded {
            return None;
        }
        state.generation += 1;
        let generation = state.generation;
        state.phase = LoadPhase::Settling(generation);
        Some(generation)
    }

    pub fn finish_settling(&self, generation: u64) -> Vec<String> {
        let mut state = self.lock();
        if state.phase != LoadPhase::Settling(generation) {
            return Vec::new();
        }
        state.phase = LoadPhase::Loaded;
        std::mem::take(&mut state.pending)
    }
}

// Must be registered during `setup()` before any `show()`; the plugin only tracks clicks for
// notifications shown after the first `on_action` handler exists.
pub fn install(app: &AppHandle<Wry>, queue: Arc<ClickQueue>) {
    let handle = app.clone();
    let _ = app.notification().on_action(move |performed| {
        if performed.action_id() != "tap" {
            return;
        }
        let batch_id = performed
            .notification()
            .and_then(|notification| notification.extra().get("batchId"))
            .and_then(serde_json::Value::as_str)
            .map(str::to_string);
        let Some(batch_id) = batch_id else {
            return;
        };
        if crate::quit::is_quitting() {
            return;
        }
        let app = handle.clone();
        let queue = Arc::clone(&queue);
        // The plugin's per-notification thread waits for the user; return quickly and do window
        // work on our own short-lived thread.
        let _ = std::thread::Builder::new().spawn(move || handle_click(&app, &queue, batch_id));
    });
}

pub fn handle_click(app: &AppHandle<Wry>, queue: &ClickQueue, batch_id: String) {
    if crate::quit::is_quitting() {
        return;
    }
    if !window::reopen_or_focus(app) {
        // Creation is queued on the main thread; make sure this click waits for the new page.
        queue.on_page_load_started();
    }
    if crate::quit::is_quitting() {
        return;
    }
    if queue.enqueue_or_emit(batch_id.clone()) == ClickDelivery::EmitNow {
        emit_click(app, batch_id);
    }
}

pub fn on_page_load_started(queue: &ClickQueue) {
    queue.on_page_load_started();
}

pub fn on_page_load_finished(app: &AppHandle<Wry>, queue: &Arc<ClickQueue>) {
    let Some(generation) = queue.on_page_load_finished() else {
        return;
    };
    let handle = app.clone();
    let queue = Arc::clone(queue);
    let _ = std::thread::Builder::new().spawn(move || {
        std::thread::sleep(PAGE_SETTLE_DELAY);
        for batch_id in queue.finish_settling(generation) {
            emit_click(&handle, batch_id);
        }
    });
}

fn emit_click(app: &AppHandle<Wry>, batch_id: String) {
    let _ = app.emit_to(
        MAIN_WINDOW_LABEL,
        NOTIFICATION_NAVIGATE_EVENT,
        NotificationClickEvent { batch_id },
    );
}

pub fn show(app: &AppHandle<Wry>, batch_id: &str, title: &str, body: &str) {
    let builder = app
        .notification()
        .builder()
        .title(title)
        .body(body)
        .extra("batchId", batch_id);
    // Electron used `silent: false`: macOS maps this to the default sound; Windows `"Default"`
    // avoids `tauri-winrt-notification` emitting `<audio silent="true"/>`.
    #[cfg(target_os = "macos")]
    let builder = builder.sound("NSUserNotificationDefaultSoundName");
    #[cfg(windows)]
    let builder = builder.sound("Default");
    let _ = builder.show();
}

pub fn permission(app: &AppHandle<Wry>) -> &'static str {
    app.notification()
        .permission_state()
        .map(map_permission_state)
        .unwrap_or("default")
}

pub fn map_permission_state(state: PermissionState) -> &'static str {
    match state {
        PermissionState::Granted => "granted",
        PermissionState::Denied => "denied",
        PermissionState::Prompt | PermissionState::PromptWithRationale => "default",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn click_event_serializes_with_camel_case_batch_id() {
        let json = serde_json::to_value(NotificationClickEvent {
            batch_id: "b-1".into(),
        })
        .expect("json");
        assert_eq!(json, serde_json::json!({ "batchId": "b-1" }));
    }

    #[test]
    fn clicks_during_settling_stay_queued_and_flush_in_order() {
        let queue = ClickQueue::default();
        assert_eq!(queue.enqueue_or_emit("b1".into()), ClickDelivery::Queued);
        let generation = queue.on_page_load_finished().expect("settling");
        // Arriving after `Finished` but before the settle delay must NOT emit early.
        assert_eq!(queue.enqueue_or_emit("b2".into()), ClickDelivery::Queued);
        assert_eq!(queue.finish_settling(generation), vec!["b1", "b2"]);
        assert_eq!(queue.enqueue_or_emit("b3".into()), ClickDelivery::EmitNow);
    }

    #[test]
    fn reload_during_settling_discards_stale_flush_and_keeps_clicks_for_new_load() {
        let queue = ClickQueue::default();
        queue.enqueue_or_emit("b1".into());
        let first = queue.on_page_load_finished().expect("first");
        queue.enqueue_or_emit("b2".into());
        queue.on_page_load_started();
        assert!(
            queue.finish_settling(first).is_empty(),
            "stale generation must not flush"
        );
        assert_eq!(queue.enqueue_or_emit("b3".into()), ClickDelivery::Queued);
        let second = queue.on_page_load_finished().expect("second");
        assert_ne!(first, second);
        assert_eq!(queue.finish_settling(second), vec!["b1", "b2", "b3"]);
    }

    #[test]
    fn queue_is_bounded() {
        let queue = ClickQueue::default();
        for index in 0..(MAX_PENDING_CLICKS + 5) {
            queue.enqueue_or_emit(format!("b{index}"));
        }
        let generation = queue.on_page_load_finished().expect("settling");
        let drained = queue.finish_settling(generation);
        assert_eq!(drained.len(), MAX_PENDING_CLICKS);
        assert_eq!(drained.first().map(String::as_str), Some("b5"));
    }

    #[test]
    fn maps_permission_states_to_web_values() {
        assert_eq!(map_permission_state(PermissionState::Granted), "granted");
        assert_eq!(map_permission_state(PermissionState::Denied), "denied");
        assert_eq!(map_permission_state(PermissionState::Prompt), "default");
        assert_eq!(
            map_permission_state(PermissionState::PromptWithRationale),
            "default"
        );
    }
}
