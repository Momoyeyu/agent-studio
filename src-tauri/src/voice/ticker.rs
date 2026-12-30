use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use super::capture::{lock_buffer, CaptureBuffer};
use super::session::{sleep_unless_stopped, Phase};
use super::{VoiceError, VoiceManager, VoiceStateEvent, VoiceStatus};

const TICK_INTERVAL: Duration = Duration::from_millis(100);

// Emits `recording` progress (including `cap_reached`) at ~10 Hz and owns off-RT-thread failure
// handling for stream errors. Reaching the 120 s cap is not a failure.
pub(super) fn spawn(
    manager: &Arc<VoiceManager>,
    generation: u64,
    buffer: Arc<Mutex<CaptureBuffer>>,
    stop: Arc<AtomicBool>,
) -> JoinHandle<()> {
    let manager = Arc::clone(manager);
    std::thread::spawn(move || {
        while sleep_unless_stopped(&stop, TICK_INTERVAL) {
            if !tick(&manager, generation, &buffer) {
                return;
            }
        }
    })
}

// One 100 ms progress tick. Returns `false` once the session left `Recording`.
// Reads the buffer before taking `emit_lock` so the failure path can join the partial worker
// without holding it, and snapshots `inner` under `emit_lock` so a tick never emits a partial
// older than one already emitted by `partial::publish`.
pub(super) fn tick(
    manager: &VoiceManager,
    generation: u64,
    buffer: &Arc<Mutex<CaptureBuffer>>,
) -> bool {
    let (level, cap_reached, failure) = {
        let guard = lock_buffer(buffer);
        (guard.level(), guard.is_cap_reached(), guard.failure())
    };
    if let Some(error) = failure {
        fail_recording(manager, generation, error);
        return false;
    }
    let _emit = manager.lock_emit();
    let event = {
        let inner = manager.lock_inner();
        let Phase::Recording(recording) = &inner.phase else {
            return false;
        };
        if recording.generation != generation {
            return false;
        }
        VoiceStateEvent {
            session_id: Some(recording.session_id.clone()),
            status: VoiceStatus::Recording,
            elapsed_ms: recording.elapsed_ms(),
            level,
            partial_text: recording.partial_text.clone(),
            cap_reached,
            error: None,
        }
    };
    manager.emit(event);
    true
}

fn fail_recording(manager: &VoiceManager, generation: u64, error: VoiceError) {
    let mut recording = {
        let mut inner = manager.lock_inner();
        let ours = matches!(&inner.phase, Phase::Recording(recording) if recording.generation == generation);
        if !ours {
            return;
        }
        match std::mem::replace(&mut inner.phase, Phase::Idle) {
            Phase::Recording(recording) => recording,
            _ => return,
        }
    };
    let session_id = recording.session_id.clone();
    let elapsed_ms = recording.elapsed_ms();
    recording.stop_capture();
    let _emit = manager.lock_emit();
    manager.emit(VoiceStateEvent::idle(
        Some(session_id),
        elapsed_ms,
        Some(error),
    ));
}
