use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use super::{harness, wait_until, FakeCapture, FakeEngine};
use crate::voice::{VoiceErrorCode, VoiceStatus};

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
