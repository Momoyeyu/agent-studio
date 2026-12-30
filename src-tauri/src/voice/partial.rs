use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use super::capture::{lock_buffer, CaptureBuffer};
use super::cleanup::postprocess_asr_text;
use super::session::{sleep_unless_stopped, Phase};
use super::vad::{lock_detector, SharedDetector};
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
//     earlier words intact (unlike a tail-window cap) while limiting decode duty to ~33% until the
//     5 s cap. Slow devices and long recordings can exceed that share.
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
    detector: SharedDetector,
    config: VoiceModelConfig,
    stop: Arc<AtomicBool>,
) -> JoinHandle<()> {
    let manager = Arc::clone(manager);
    std::thread::spawn(move || {
        let mut wait = POLL_INTERVAL;
        let mut audio = PartialAudio::default();
        while sleep_unless_stopped(&stop, wait) {
            match run_once(
                &manager, generation, &buffer, &detector, &config, &mut audio, &stop,
            ) {
                Step::Stop => return,
                Step::PollSoon => wait = POLL_INTERVAL,
                Step::Backoff => wait = MIN_PARTIAL_INTERVAL,
                Step::Decoded(decode) => {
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
    Decoded(Duration),
}

#[derive(Default)]
struct PartialAudio {
    samples: Vec<f32>,
    last_decoded: usize,
}

fn run_once(
    manager: &VoiceManager,
    generation: u64,
    buffer: &Arc<Mutex<CaptureBuffer>>,
    detector: &SharedDetector,
    config: &VoiceModelConfig,
    audio: &mut PartialAudio,
    stop: &AtomicBool,
) -> Step {
    let end = {
        let capture = lock_buffer(buffer);
        if capture.is_cap_reached() || capture.failure().is_some() {
            return Step::Stop;
        }
        capture.sample_count()
    };
    if end < MIN_TRANSCRIBE_SAMPLES {
        return Step::PollSoon;
    }
    if end < audio.last_decoded + MIN_NEW_SAMPLES {
        return Step::Backoff;
    }
    // The stream only appends. release() drains it after this worker exits.
    // Busy engines may need to retry the same audio, without a new allocation.
    if audio.samples.len() < end {
        audio.samples.reserve(end - audio.samples.len());
        lock_buffer(buffer).copy_since(&mut audio.samples, end);
    }
    if !lock_detector(detector).accept(&audio.samples) {
        return Step::PollSoon;
    }
    if stop.load(Ordering::Acquire) {
        return Step::Stop;
    }
    let started = Instant::now();
    let text = match manager.engine.try_transcribe(config, &audio.samples) {
        Ok(Some(text)) => postprocess_asr_text(&text),
        Ok(None) => return Step::PollSoon,
        Err(_) => return Step::Backoff,
    };
    let decode = started.elapsed();
    if !publish(manager, generation, buffer, text) {
        return Step::Stop;
    }
    audio.last_decoded = end;
    Step::Decoded(decode)
}

// Stores and emits a changed partial only while this generation still owns `Recording`, so stale
// decodes finishing after `stop()` / `cancel()` / error are dropped. Holds `emit_lock` across the
// update and `emit` (releasing `inner` first) so ticks and partials reach the sink newest-first.
// Returns `false` once the session left `Recording`.
pub(super) fn publish(
    manager: &VoiceManager,
    generation: u64,
    buffer: &Arc<Mutex<CaptureBuffer>>,
    partial_text: String,
) -> bool {
    let _emit = manager.lock_emit();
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
        let (level, cap_reached) = {
            let guard = lock_buffer(buffer);
            (guard.level(), guard.is_cap_reached())
        };
        VoiceStateEvent {
            session_id: Some(recording.session_id.clone()),
            status: VoiceStatus::Recording,
            elapsed_ms: recording.elapsed_ms(),
            level,
            partial_text,
            cap_reached,
            error: None,
        }
    };
    manager.emit(event);
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::voice::capture::measure_speech_activity;
    use crate::voice::vad::{EnergySpeechDetector, SpeechDetector};

    #[test]
    fn incremental_energy_detector_matches_the_whole_recording_across_frame_boundaries() {
        let mut buffer = CaptureBuffer::default();
        let mut audio = PartialAudio::default();
        let mut detector = EnergySpeechDetector::default();
        let mut reference = Vec::new();
        let mut heard = false;
        for (i, length) in [
            1599, 1, 2, 3199, 432, 9801, 640, 1120, 1600, 37, 0, 10000, 1,
        ]
        .into_iter()
        .cycle()
        .take(117)
        .enumerate()
        {
            let level = if i % 7 == 2 { 0.19 } else { 0.001 };
            let chunk = vec![level; length];
            reference.extend_from_slice(&chunk);
            buffer.push_samples(&chunk);
            let end = buffer.sample_count();
            buffer.copy_since(&mut audio.samples, end);
            buffer.copy_since(&mut audio.samples, end);
            assert_eq!(reference, audio.samples);
            let expected = measure_speech_activity(&reference).is_speech;
            assert_eq!(detector.accept(&audio.samples), expected);
            assert_eq!(detector.accept(&audio.samples), expected);
            assert_eq!(detector.finish(), expected);
            heard |= expected;
        }
        assert!(heard);
        assert_eq!(buffer.take_samples(), reference);
    }

    #[test]
    fn late_samples_stay_out_of_the_current_poll() {
        let mut buffer = CaptureBuffer::default();
        buffer.push_samples(&[1.0, 2.0]);
        let end = buffer.sample_count();
        buffer.push_samples(&[3.0]);
        let mut mirror = Vec::new();
        buffer.copy_since(&mut mirror, end);
        assert_eq!(mirror, [1.0, 2.0]);
        buffer.copy_since(&mut mirror, buffer.sample_count());
        assert_eq!(mirror, [1.0, 2.0, 3.0]);
    }
}
