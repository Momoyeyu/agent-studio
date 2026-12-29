use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

use super::capture::{lock_buffer, CaptureBuffer};
use super::session::{sleep_unless_stopped, Phase};
use super::{VoiceError, VoiceManager, VoiceStateEvent, VoiceStatus};

const TICK_INTERVAL: Duration = Duration::from_millis(100);
const MAX_RECORDING_MESSAGE: &str = "录音已达 120 秒上限";

// Emits `recording` progress at ~10 Hz and owns off-RT-thread failure handling (stream errors and
// the 120 s cap).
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
fn tick(manager: &VoiceManager, generation: u64, buffer: &Arc<Mutex<CaptureBuffer>>) -> bool {
    let (session_id, elapsed_ms, partial_text) = {
        let inner = manager.lock_inner();
        let Phase::Recording(recording) = &inner.phase else {
            return false;
        };
        if recording.generation != generation {
            return false;
        }
        (
            recording.session_id.clone(),
            recording.elapsed_ms(),
            recording.partial_text.clone(),
        )
    };
    let (level, cap_reached, stream_error) = {
        let mut guard = lock_buffer(buffer);
        (guard.level(), guard.is_cap_reached(), guard.take_error())
    };
    let failure = stream_error
        .or_else(|| cap_reached.then(|| VoiceError::engine_failed(MAX_RECORDING_MESSAGE)));
    if let Some(error) = failure {
        fail_recording(manager, generation, &session_id, elapsed_ms, error);
        return false;
    }
    manager.emit(VoiceStateEvent {
        session_id: Some(session_id),
        status: VoiceStatus::Recording,
        elapsed_ms,
        level,
        partial_text,
        error: None,
    });
    true
}

fn fail_recording(
    manager: &VoiceManager,
    generation: u64,
    session_id: &str,
    elapsed_ms: u64,
    error: VoiceError,
) {
    let recording = {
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
    let mut recording = recording;
    recording.release();
    manager.emit(VoiceStateEvent::idle(
        Some(session_id.to_string()),
        elapsed_ms,
        Some(error),
    ));
}
