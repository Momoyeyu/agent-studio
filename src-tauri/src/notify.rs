use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Wry};
use tauri_plugin_notification::NotificationExt;
#[cfg(not(target_os = "macos"))]
use tauri_plugin_notification::PermissionState;

use crate::window::{self, MAIN_WINDOW_LABEL};

#[cfg(target_os = "macos")]
mod macos;

pub const NOTIFICATION_NAVIGATE_EVENT: &str = "host://notification-navigate";
const MAX_PENDING_CLICKS: usize = 32;
const MAX_REMEMBERED_PAYLOADS: usize = 128;
// Grace period after `PageLoadEvent::Finished` so React mounts (StrictMode double-mount included)
// and registers `listen()` before clicks for a freshly loaded/recreated window are delivered.
const PAGE_SETTLE_DELAY: Duration = Duration::from_millis(400);
// After `Loaded`, React may still be mounting; attach the show-time payload for clicks inside this
// window so a fresh page with empty `pendingBatches` still navigates.
const STARTUP_PAYLOAD_WINDOW: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotificationNavigatePayload {
    pub project_id: Option<String>,
    pub task_id: String,
    pub node_id: String,
}

impl NotificationNavigatePayload {
    pub fn from_value(value: Option<&serde_json::Value>) -> Option<Self> {
        let mut payload: Self = serde_json::from_value(value?.clone()).ok()?;
        if payload.task_id.is_empty() || payload.node_id.is_empty() {
            return None;
        }
        payload.project_id = payload.project_id.filter(|id| !id.is_empty());
        Some(payload)
    }
}

// Flattened to match T4 `normalizeNotificationClick`: `{ batchId }` or
// `{ batchId, project_id, task_id, node_id }` (`project_id` is `null` for independent tasks).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationClickEvent {
    pub batch_id: String,
    #[serde(flatten, skip_serializing_if = "Option::is_none")]
    pub payload: Option<NotificationNavigatePayload>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LoadPhase {
    Unloaded,
    Settling(u64),
    Loaded(Instant),
}

#[derive(Debug, Default)]
struct PayloadStore {
    by_batch: HashMap<String, NotificationNavigatePayload>,
    order: VecDeque<String>,
}

impl PayloadStore {
    fn remember(&mut self, batch_id: String, payload: NotificationNavigatePayload) {
        if !self.by_batch.contains_key(&batch_id) {
            self.order.push_back(batch_id.clone());
            while self.order.len() > MAX_REMEMBERED_PAYLOADS {
                if let Some(evicted) = self.order.pop_front() {
                    self.by_batch.remove(&evicted);
                }
            }
        }
        self.by_batch.insert(batch_id, payload);
    }

    fn get(&self, batch_id: &str) -> Option<NotificationNavigatePayload> {
        self.by_batch.get(batch_id).cloned()
    }
}

#[derive(Debug)]
struct QueueState {
    phase: LoadPhase,
    generation: u64,
    pending: Vec<String>,
    payloads: PayloadStore,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ClickDelivery {
    EmitNow(Option<NotificationNavigatePayload>),
    Queued,
}

#[derive(Debug, PartialEq, Eq)]
pub struct QueuedClick {
    pub batch_id: String,
    pub payload: Option<NotificationNavigatePayload>,
}

// Generation-tracked readiness queue: clicks arriving before the page settles stay queued and are
// flushed in order only if no newer navigation/reload started in the meantime. Clicks flushed after
// a page load (or emitted within `STARTUP_PAYLOAD_WINDOW` of `Loaded`) carry the persisted show-time
// `payload` because a reload wipes renderer batch memory; later live clicks emit `{ batchId }` only
// so the renderer re-picks lazily via `isAttentionActive`.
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
                payloads: PayloadStore::default(),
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

    pub fn remember_payload(&self, batch_id: &str, payload: NotificationNavigatePayload) {
        self.lock().payloads.remember(batch_id.to_string(), payload);
    }

    pub fn enqueue_or_emit(&self, batch_id: String) -> ClickDelivery {
        self.enqueue_or_emit_at(batch_id, Instant::now())
    }

    fn enqueue_or_emit_at(&self, batch_id: String, now: Instant) -> ClickDelivery {
        let mut state = self.lock();
        if let LoadPhase::Loaded(loaded_at) = state.phase {
            let in_window = now.saturating_duration_since(loaded_at) < STARTUP_PAYLOAD_WINDOW;
            let payload = in_window.then(|| state.payloads.get(&batch_id)).flatten();
            return ClickDelivery::EmitNow(payload);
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

    pub fn finish_settling(&self, generation: u64) -> Vec<QueuedClick> {
        self.finish_settling_at(generation, Instant::now())
    }

    fn finish_settling_at(&self, generation: u64, now: Instant) -> Vec<QueuedClick> {
        let mut state = self.lock();
        if state.phase != LoadPhase::Settling(generation) {
            return Vec::new();
        }
        state.phase = LoadPhase::Loaded(now);
        let pending = std::mem::take(&mut state.pending);
        pending
            .into_iter()
            .map(|batch_id| {
                let payload = state.payloads.get(&batch_id);
                QueuedClick { batch_id, payload }
            })
            .collect()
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
    if let ClickDelivery::EmitNow(payload) = queue.enqueue_or_emit(batch_id.clone()) {
        emit_click(app, NotificationClickEvent { batch_id, payload });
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
        for click in queue.finish_settling(generation) {
            emit_click(
                &handle,
                NotificationClickEvent {
                    batch_id: click.batch_id,
                    payload: click.payload,
                },
            );
        }
    });
}

fn emit_click(app: &AppHandle<Wry>, event: NotificationClickEvent) {
    let _ = app.emit_to(MAIN_WINDOW_LABEL, NOTIFICATION_NAVIGATE_EVENT, event);
}

pub fn show(
    app: &AppHandle<Wry>,
    queue: &ClickQueue,
    batch_id: &str,
    title: &str,
    body: &str,
    payload: Option<NotificationNavigatePayload>,
) {
    if let Some(payload) = payload {
        queue.remember_payload(batch_id, payload);
    }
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

// Blocking (bounded wait on an OS callback on macOS): call from `spawn_blocking`, never the main thread.
#[cfg(target_os = "macos")]
pub fn permission(_app: &AppHandle<Wry>) -> &'static str {
    macos::permission()
}

#[cfg(not(target_os = "macos"))]
pub fn permission(app: &AppHandle<Wry>) -> &'static str {
    app.notification()
        .permission_state()
        .map(map_permission_state)
        .unwrap_or("default")
}

#[cfg(target_os = "macos")]
pub fn request_permission(_app: &AppHandle<Wry>) -> &'static str {
    macos::request_permission()
}

#[cfg(not(target_os = "macos"))]
pub fn request_permission(app: &AppHandle<Wry>) -> &'static str {
    app.notification()
        .request_permission()
        .map(map_permission_state)
        .unwrap_or("default")
}

#[cfg(not(target_os = "macos"))]
pub fn map_permission_state(state: PermissionState) -> &'static str {
    match state {
        PermissionState::Granted => "granted",
        PermissionState::Denied => "denied",
        PermissionState::Prompt | PermissionState::PromptWithRationale => "default",
    }
}

#[cfg(test)]
mod tests;
