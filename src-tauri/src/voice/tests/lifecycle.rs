use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use super::{harness, wait_until, FakeCapture, FakeEngine};
use crate::voice::capture::MIN_SPEECH_LEVEL;
use crate::voice::{VoiceErrorCode, VoiceStatus, VoiceTranscript};

#[test]
fn stream_error_during_recording_releases_stream_and_emits_idle() {
    let capture = FakeCapture::ok();
    let (manager, events, _dir) = harness(Arc::clone(&capture), FakeEngine::ok("x"));
    let started = manager.start().expect("start");
    capture.push_error(VoiceErrorCode::NoInputDevice);

    let released = wait_until(Duration::from_secs(2), || capture.is_released());
    assert!(released, "stream must be dropped after a capture error");
    assert_eq!(manager.state().status, VoiceStatus::Idle);
    let events = events.lock().expect("events");
    let last = events.last().expect("error event");
    assert_eq!(last.status, VoiceStatus::Idle);
    assert_eq!(
        last.session_id.as_deref(),
        Some(started.session_id.as_str())
    );
    assert_eq!(
        last.error.as_ref().map(|error| error.code),
        Some(VoiceErrorCode::NoInputDevice)
    );
}

#[test]
fn recording_cap_during_recording_releases_stream_and_emits_idle() {
    let capture = FakeCapture::ok();
    let (manager, events, _dir) = harness(Arc::clone(&capture), FakeEngine::ok("x"));
    manager.start().expect("start");
    capture.fill_to_cap();

    let released = wait_until(Duration::from_secs(2), || capture.is_released());
    assert!(released, "stream must be dropped at the 120 s cap");
    assert_eq!(manager.state().status, VoiceStatus::Idle);
    let last = events
        .lock()
        .expect("events")
        .last()
        .cloned()
        .expect("event");
    assert_eq!(last.status, VoiceStatus::Idle);
    let error = last.error.expect("cap error");
    assert_eq!(error.code, VoiceErrorCode::EngineFailed);
    assert_eq!(error.message, "录音已达 120 秒上限");
}

#[test]
fn short_recording_returns_empty_transcript_without_calling_engine() {
    let capture = FakeCapture::ok();
    let engine = FakeEngine::ok("should not run");
    let (manager, _events, _dir) = harness(Arc::clone(&capture), Arc::clone(&engine));
    let started = manager.start().expect("start");
    capture.push_audio(3_999); // < 250 ms at 16 kHz
    let transcript = manager.stop(&started.session_id).expect("stop");
    assert_eq!(transcript.text, "");
    assert_eq!(transcript.duration_ms, 249);
    assert_eq!(transcript.elapsed_ms, 0);
    assert_eq!(engine.calls.load(Ordering::SeqCst), 0);
    assert!(capture.is_released());
    assert_eq!(manager.state().status, VoiceStatus::Idle);
}

#[test]
fn engine_failure_releases_stream_and_emits_idle_error() {
    let capture = FakeCapture::ok();
    let (manager, events, _dir) = harness(Arc::clone(&capture), FakeEngine::failing());
    let started = manager.start().expect("start");
    capture.push_audio(8_000);
    let error = manager.stop(&started.session_id).expect_err("decode fails");
    assert_eq!(error.code, VoiceErrorCode::EngineFailed);
    assert!(capture.is_released());
    assert_eq!(manager.state().status, VoiceStatus::Idle);
    let last = events
        .lock()
        .expect("events")
        .last()
        .cloned()
        .expect("event");
    assert_eq!(last.status, VoiceStatus::Idle);
    assert_eq!(last.error, Some(error));
}

#[test]
fn cancel_during_transcription_discards_result() {
    let capture = FakeCapture::ok();
    let (engine, entered_rx, release_tx) = FakeEngine::gated();
    let (manager, events, _dir) = harness(Arc::clone(&capture), engine);
    let started = manager.start().expect("start");
    capture.push_audio(8_000);

    let stopper = {
        let manager = Arc::clone(&manager);
        let session_id = started.session_id.clone();
        std::thread::spawn(move || manager.stop(&session_id))
    };
    entered_rx
        .recv_timeout(Duration::from_secs(2))
        .expect("engine entered");
    assert!(capture.is_released(), "stream dropped before decoding");
    assert_eq!(manager.state().status, VoiceStatus::Transcribing);

    manager.cancel(&started.session_id).expect("cancel");
    assert_eq!(manager.state().status, VoiceStatus::Idle);
    release_tx.send(()).expect("release engine");

    let error = stopper.join().expect("stop thread").expect_err("cancelled");
    assert_eq!(error.code, VoiceErrorCode::EngineFailed);
    assert_eq!(manager.state().status, VoiceStatus::Idle);
    let idle_events = events
        .lock()
        .expect("events")
        .iter()
        .filter(|event| event.status == VoiceStatus::Idle)
        .count();
    assert_eq!(idle_events, 1, "cancelled stop must not emit a second idle");
}

#[test]
fn shutdown_releases_stream_without_emitting() {
    let capture = FakeCapture::ok();
    let (manager, events, _dir) = harness(Arc::clone(&capture), FakeEngine::ok("x"));
    manager.start().expect("start");
    let count = events.lock().expect("events").len();
    manager.shutdown();
    assert!(capture.is_released(), "stream must be dropped on shutdown");
    assert_eq!(manager.state().status, VoiceStatus::Idle);
    assert_eq!(events.lock().expect("events").len(), count);
}

fn amplitude_for_dbfs(dbfs: f32) -> f32 {
    10.0_f32.powf(dbfs / 20.0)
}

fn sine_wave(samples: usize, amplitude: f32) -> Vec<f32> {
    let step = 2.0 * std::f32::consts::PI * 440.0 / 16_000.0;
    (0..samples)
        .map(|i| amplitude * (step * i as f32).sin())
        .collect()
}

fn stop_with_samples(samples: &[f32]) -> (VoiceTranscript, usize) {
    let capture = FakeCapture::ok();
    let engine = FakeEngine::ok("transcribed");
    let (manager, _events, _dir) = harness(Arc::clone(&capture), Arc::clone(&engine));
    let started = manager.start().expect("start");
    capture.push_samples(samples);
    let transcript = manager.stop(&started.session_id).expect("stop");
    assert!(capture.is_released());
    assert_eq!(manager.state().status, VoiceStatus::Idle);
    (transcript, engine.calls.load(Ordering::SeqCst))
}

#[test]
fn digital_silence_skips_engine_and_returns_empty_transcript() {
    let (transcript, calls) = stop_with_samples(&vec![0.0_f32; 51_200]); // 3.2 s, QA repro length
    assert_eq!(transcript.text, "");
    assert_eq!(transcript.duration_ms, 3_200);
    assert_eq!(transcript.elapsed_ms, 0);
    assert_eq!(calls, 0);
}

#[test]
fn room_noise_floor_skips_engine_and_returns_empty_transcript() {
    // -55 dBFS low-level noise (quiet-room mic floor) must never reach SenseVoice.
    let noise = vec![amplitude_for_dbfs(-55.0); 16_000];
    let (transcript, calls) = stop_with_samples(&noise);
    assert_eq!(transcript.text, "");
    assert_eq!(transcript.elapsed_ms, 0);
    assert_eq!(calls, 0);
}

#[test]
fn speech_level_signal_reaches_engine() {
    // 440 Hz sine peaking at -25 dBFS (RMS ~ -28 dBFS): 1 s = 440 whole cycles at 16 kHz.
    let (transcript, calls) = stop_with_samples(&sine_wave(16_000, amplitude_for_dbfs(-25.0)));
    assert_eq!(transcript.text, "transcribed");
    assert_eq!(calls, 1);
}

#[test]
fn energy_gate_boundary_just_below_and_above_min_speech_level() {
    let threshold_dbfs = MIN_SPEECH_LEVEL * 60.0 - 60.0;
    let below = vec![amplitude_for_dbfs(threshold_dbfs - 1.0); 16_000];
    let (rejected, below_calls) = stop_with_samples(&below);
    assert_eq!(rejected.text, "");
    assert_eq!(below_calls, 0);

    let above = vec![amplitude_for_dbfs(threshold_dbfs + 1.0); 16_000];
    let (accepted, above_calls) = stop_with_samples(&above);
    assert_eq!(accepted.text, "transcribed");
    assert_eq!(above_calls, 1);
}
