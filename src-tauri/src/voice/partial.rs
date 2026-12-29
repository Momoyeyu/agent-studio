use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use super::capture::{lock_buffer, measure_speech_activity, CaptureBuffer};
use super::cleanup::postprocess_asr_text;
use super::session::{sleep_unless_stopped, Phase};
use super::{
    VoiceEngine, VoiceManager, VoiceModelConfig, VoiceStateEvent, VoiceStatus,
    MIN_TRANSCRIBE_SAMPLES,
};

// Live partial cadence, measured by `tests/voice_asr_accuracy` against the bundled
// SenseVoiceSmall-int8 (4 threads): cold load ~420 ms; warm decode scales ~35 ms per second of
// audio (1 s: 41 ms, 5 s: 152 ms, 15 s: 433 ms, 30 s: 920 ms, 60 s: 2.1 s).
//   - Until speech is detected, poll every 200 ms (speech gate costs ~1 ms at 5 s, ~14 ms at 60 s)
//     so the first partial lands quickly without spinning the decoder on room silence.
//   - After each decode, wait `clamp(2 * decode, 700 ms, 5 s)`: re-decoding the full buffer keeps
//     earlier words intact (unlike a tail-window cap) while bounding decode duty to <= ~35% at any
//     recording length on any CPU.
const POLL_INTERVAL: Duration = Duration::from_millis(200);
const MIN_PARTIAL_INTERVAL: Duration = Duration::from_millis(700);
const MAX_PARTIAL_INTERVAL: Duration = Duration::from_secs(5);
const MIN_NEW_SAMPLES: usize = MIN_TRANSCRIBE_SAMPLES;

pub(super) fn next_interval(last_decode: Duration) -> Duration {
    (last_decode * 2).clamp(MIN_PARTIAL_INTERVAL, MAX_PARTIAL_INTERVAL)
}

// Loads the recognizer off the caller's thread so the first partial doesn't pay the cold load.
// Never blocks `start()`; a panic or load failure leaves the engine unloaded and retryable.
pub(super) fn spawn_prewarm(engine: Arc<dyn VoiceEngine>, config: VoiceModelConfig) {
    std::thread::spawn(move || {
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| engine.prewarm(&config)));
    });
}

// Re-decodes the growing buffer while `Recording` and publishes changed provisional text
// immediately. Never queues behind a busy engine and never publishes once the session leaves
// `Recording`.
pub(super) fn spawn(
    manager: &Arc<VoiceManager>,
    generation: u64,
    buffer: Arc<Mutex<CaptureBuffer>>,
    config: VoiceModelConfig,
    stop: Arc<AtomicBool>,
) -> JoinHandle<()> {
    let manager = Arc::clone(manager);
    std::thread::spawn(move || {
        let mut wait = POLL_INTERVAL;
        let mut last_decoded = 0_usize;
        while sleep_unless_stopped(&stop, wait) {
            match run_once(&manager, generation, &buffer, &config, last_decoded) {
                Step::Stop => return,
                Step::PollSoon => wait = POLL_INTERVAL,
                Step::Backoff => wait = MIN_PARTIAL_INTERVAL,
                Step::Decoded { samples, decode } => {
                    last_decoded = samples;
                    wait = next_interval(decode);
                }
            }
        }
    })
}

enum Step {
    Stop,
    // Not enough audio, no speech yet, or the engine is busy: check again soon.
    PollSoon,
    // Nothing new since the last decode, or a transient decode error: wait a full interval.
    Backoff,
    Decoded { samples: usize, decode: Duration },
}

fn run_once(
    manager: &VoiceManager,
    generation: u64,
    buffer: &Arc<Mutex<CaptureBuffer>>,
    config: &VoiceModelConfig,
    last_decoded: usize,
) -> Step {
    let samples = lock_buffer(buffer).snapshot();
    if samples.len() < MIN_TRANSCRIBE_SAMPLES {
        return Step::PollSoon;
    }
    if samples.len() < last_decoded.saturating_add(MIN_NEW_SAMPLES) {
        return Step::Backoff;
    }
    if !measure_speech_activity(&samples).is_speech {
        return Step::PollSoon;
    }
    let started = Instant::now();
    let text = match manager.engine.try_transcribe(config, &samples) {
        Ok(Some(text)) => postprocess_asr_text(&text),
        Ok(None) => return Step::PollSoon,
        Err(_) => return Step::Backoff,
    };
    let decode = started.elapsed();
    if !publish(manager, generation, buffer, text) {
        return Step::Stop;
    }
    Step::Decoded {
        samples: samples.len(),
        decode,
    }
}

// Stores and emits a changed partial only while this generation still owns `Recording`, so stale
// decodes finishing after `stop()` / `cancel()` / error are dropped. Returns `false` once the
// session left `Recording`.
pub(super) fn publish(
    manager: &VoiceManager,
    generation: u64,
    buffer: &Arc<Mutex<CaptureBuffer>>,
    partial_text: String,
) -> bool {
    let event = {
        let mut inner = manager.lock_inner();
        let Phase::Recording(recording) = &mut inner.phase else {
            return false;
        };
        if recording.generation != generation {
            return false;
        }
        if recording.partial_text == partial_text {
            return true;
        }
        recording.partial_text = partial_text.clone();
        VoiceStateEvent {
            session_id: Some(recording.session_id.clone()),
            status: VoiceStatus::Recording,
            elapsed_ms: recording.elapsed_ms(),
            level: lock_buffer(buffer).level(),
            partial_text,
            error: None,
        }
    };
    manager.emit(event);
    true
}
