use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::{harness, wait_until, FakeCapture, FakeEngine};
use crate::voice::{VoiceErrorCode, VoiceStateEvent, VoiceStatus, VoiceTranscript};

// `fail_recording` drops the stream just before emitting `Idle`, so wait for the event as well.
fn wait_for_idle_event(events: &Arc<Mutex<Vec<VoiceStateEvent>>>) -> bool {
    wait_until(Duration::from_secs(2), || {
        events
            .lock()
            .expect("events")
            .last()
            .is_some_and(|event| event.status == VoiceStatus::Idle)
    })
}

#[test]
fn device_failure_reaches_the_editor_before_a_slow_partial_finishes() {
    let capture = FakeCapture::ok();
    let (engine, entered, release) = FakeEngine::gated();
    let (manager, events, _dir) = harness(Arc::clone(&capture), engine);
    let started = manager.start().expect("start");
    capture.push_audio(16_000);
    entered
        .recv_timeout(Duration::from_secs(3))
        .expect("partial started");
    capture.push_error(VoiceErrorCode::NoInputDevice);
    let notified = wait_for_idle_event(&events);
    let released = capture.is_released();
    release.send(()).expect("release partial");
    assert!(notified && released);
    let events = events.lock().expect("events");
    let last = events.last().expect("idle");
    assert_eq!(last.session_id.as_ref(), Some(&started.session_id));
    assert_eq!(
        last.error.as_ref().map(|e| e.code),
        Some(VoiceErrorCode::NoInputDevice)
    );
}

#[test]
fn stream_error_during_recording_releases_stream_and_emits_idle() {
    let capture = FakeCapture::ok();
    let (manager, events, _dir) = harness(Arc::clone(&capture), FakeEngine::ok("x"));
    let started = manager.start().expect("start");
    capture.push_error(VoiceErrorCode::NoInputDevice);

    let released = wait_until(Duration::from_secs(2), || capture.is_released());
    assert!(released, "stream must be dropped after a capture error");
    assert!(wait_for_idle_event(&events), "idle event must be emitted");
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

fn wait_for_cap_event(events: &Arc<Mutex<Vec<VoiceStateEvent>>>) -> bool {
    wait_until(Duration::from_secs(2), || {
        events
            .lock()
            .expect("events")
            .iter()
            .any(|event| event.status == VoiceStatus::Recording && event.cap_reached)
    })
}

#[test]
fn recording_cap_emits_cap_reached_without_failing_the_session() {
    let capture = FakeCapture::ok();
    let (manager, events, _dir) = harness(Arc::clone(&capture), FakeEngine::ok("x"));
    manager.start().expect("start");
    capture.fill_to_cap();

    assert!(
        wait_for_cap_event(&events),
        "ticker must emit recording with cap_reached=true"
    );
    assert!(
        !capture.is_released(),
        "cap must not tear down the stream; the renderer drives Stop"
    );
    let state = manager.state();
    assert_eq!(state.status, VoiceStatus::Recording);
    assert!(state.cap_reached);
    assert!(
        events
            .lock()
            .expect("events")
            .iter()
            .all(|e| e.error.is_none()),
        "cap must never emit an error"
    );
}

#[test]
fn stop_after_cap_transcribes_captured_audio_instead_of_discarding_it() {
    let capture = FakeCapture::ok();
    let engine = FakeEngine::ok("capped transcript");
    let (manager, events, _dir) = harness(Arc::clone(&capture), Arc::clone(&engine));
    let started = manager.start().expect("start");
    capture.fill_to_cap();
    assert!(
        wait_until(Duration::from_secs(2), || {
            events
                .lock()
                .expect("events")
                .iter()
                .filter(|e| e.cap_reached)
                .count()
                >= 4
        }),
        "a delayed renderer should still be able to stop at the cap"
    );

    let transcript = manager.stop(&started.session_id).expect("stop at cap");
    assert!(transcript.cap_reached);
    assert_eq!(transcript.text, "capped transcript");
    assert_eq!(transcript.duration_ms, 120_000);
    assert_eq!(engine.calls.load(Ordering::SeqCst), 1);
    assert!(capture.is_released());
    assert_eq!(manager.state().status, VoiceStatus::Idle);
    let last = events
        .lock()
        .expect("events")
        .last()
        .cloned()
        .expect("idle");
    assert_eq!(last.status, VoiceStatus::Idle);
    assert!(!last.cap_reached);
    assert_eq!(last.error, None);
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

#[test]
fn cancel_active_releases_stream_emits_idle_and_allows_immediate_restart() {
    let capture = FakeCapture::ok();
    let (manager, events, _dir) = harness(Arc::clone(&capture), FakeEngine::ok("x"));
    let started = manager.start().expect("start");
    assert_eq!(manager.state().status, VoiceStatus::Recording);

    manager.cancel_active();
    assert!(
        capture.is_released(),
        "stream must be dropped on hide cancel"
    );
    assert_eq!(manager.state().status, VoiceStatus::Idle);
    assert_eq!(manager.state().session_id, None);
    let last = events
        .lock()
        .expect("events")
        .last()
        .cloned()
        .expect("idle event");
    assert_eq!(last.status, VoiceStatus::Idle);
    assert_eq!(
        last.session_id.as_deref(),
        Some(started.session_id.as_str())
    );
    assert_eq!(last.error, None);
    assert!(last.partial_text.is_empty());

    let count = events.lock().expect("events").len();
    manager.cancel_active();
    assert_eq!(
        events.lock().expect("events").len(),
        count,
        "hide cancel when already idle must not emit"
    );

    let restarted = manager.start().expect("next mic start must succeed");
    assert_ne!(restarted.session_id, started.session_id);
    assert_eq!(manager.state().status, VoiceStatus::Recording);
    manager.cancel(&restarted.session_id).expect("cleanup");
}

#[test]
fn cancel_active_during_transcription_emits_idle_and_discards_result() {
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
    assert_eq!(manager.state().status, VoiceStatus::Transcribing);

    manager.cancel_active();
    assert_eq!(manager.state().status, VoiceStatus::Idle);
    let last = events
        .lock()
        .expect("events")
        .last()
        .cloned()
        .expect("idle event");
    assert_eq!(last.status, VoiceStatus::Idle);
    assert_eq!(
        last.session_id.as_deref(),
        Some(started.session_id.as_str())
    );
    assert_eq!(last.error, None);

    release_tx.send(()).expect("release engine");
    let error = stopper.join().expect("stop thread").expect_err("cancelled");
    assert_eq!(error.code, VoiceErrorCode::EngineFailed);
    let idle_events = events
        .lock()
        .expect("events")
        .iter()
        .filter(|event| event.status == VoiceStatus::Idle)
        .count();
    assert_eq!(idle_events, 1, "cancelled stop must not emit a second idle");
}

#[test]
fn cancel_active_when_idle_or_after_shutdown_does_not_emit() {
    let capture = FakeCapture::ok();
    let (manager, events, _dir) = harness(Arc::clone(&capture), FakeEngine::ok("x"));
    manager.cancel_active();
    assert!(events.lock().expect("events").is_empty());

    manager.start().expect("start");
    manager.shutdown();
    let count = events.lock().expect("events").len();
    manager.cancel_active();
    assert_eq!(events.lock().expect("events").len(), count);
}

fn amplitude_for_dbfs(dbfs: f32) -> f32 {
    10.0_f32.powf(dbfs / 20.0)
}

// 30 interleaved 100 ms frames (3 s): 20 quiet + 10 loud, so p50 == quiet_dbfs and p95 == loud_dbfs.
fn two_level_buffer(quiet_dbfs: f32, loud_dbfs: f32) -> Vec<f32> {
    const FRAME: usize = 1_600;
    let quiet = amplitude_for_dbfs(quiet_dbfs);
    let loud = amplitude_for_dbfs(loud_dbfs);
    (0..30)
        .flat_map(|i| std::iter::repeat_n(if i % 3 == 2 { loud } else { quiet }, FRAME))
        .collect()
}

// Deterministic broadband noise scaled so whole-buffer RMS sits at `dbfs`.
fn steady_noise(samples: usize, dbfs: f32) -> Vec<f32> {
    let mut state = 0x2545_F491_u32;
    let raw: Vec<f32> = (0..samples)
        .map(|_| {
            state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (state >> 8) as f32 / 16_777_216.0 * 2.0 - 1.0
        })
        .collect();
    let rms = (raw.iter().map(|s| s * s).sum::<f32>() / samples as f32).sqrt();
    let gain = amplitude_for_dbfs(dbfs) / rms;
    raw.into_iter().map(|s| s * gain).collect()
}

// Steady 60 Hz mains hum + harmonics: flat envelope, but SenseVoice decodes it into words.
fn mains_hum(samples: usize, dbfs: f32) -> Vec<f32> {
    let raw: Vec<f32> = (0..samples)
        .map(|i| {
            let t = i as f32 / 16_000.0;
            let tau = 2.0 * std::f32::consts::PI;
            (tau * 60.0 * t).sin() + 0.5 * (tau * 120.0 * t).sin() + 0.25 * (tau * 180.0 * t).sin()
        })
        .collect();
    let rms = (raw.iter().map(|s| s * s).sum::<f32>() / samples as f32).sqrt();
    let gain = amplitude_for_dbfs(dbfs) / rms;
    raw.into_iter().map(|s| s * gain).collect()
}

fn stop_with_samples(samples: &[f32]) -> (VoiceTranscript, usize) {
    stop_with_engine(samples, FakeEngine::ok("transcribed"))
}

fn stop_with_engine(samples: &[f32], engine: Arc<FakeEngine>) -> (VoiceTranscript, usize) {
    let capture = FakeCapture::ok();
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
fn steady_room_noise_above_minus_45_dbfs_skips_engine() {
    // A1 regression: built-in mic room noise at -40..-30 dBFS passed the old whole-buffer -45 dBFS
    // gate and SenseVoice inserted "." / "。". Steady noise has no speech dynamics at any level.
    for seconds in [3_usize, 14] {
        let len = seconds * 16_000;
        for dbfs in [-50.0_f32, -45.0, -40.0, -35.0, -30.0] {
            for (kind, buffer) in [
                ("noise", steady_noise(len, dbfs)),
                ("hum", mains_hum(len, dbfs)),
            ] {
                let (transcript, calls) = stop_with_samples(&buffer);
                assert_eq!(transcript.text, "", "{kind} {dbfs} dBFS {seconds}s");
                assert_eq!(transcript.elapsed_ms, 0);
                assert_eq!(calls, 0, "{kind} {dbfs} dBFS {seconds}s reached engine");
            }
        }
    }
}

#[test]
fn speech_gate_enforces_frame_level_and_dynamic_range() {
    // `FakeEngine` provides no VAD, so `VoiceManager` exercises `EnergySpeechDetector` here.
    // Loud frames just below MIN_SPEECH_FRAME_DBFS (-40 dBFS) are rejected even with dynamics.
    let (quiet_speech, calls) = stop_with_samples(&two_level_buffer(-70.0, -41.0));
    assert_eq!(quiet_speech.text, "");
    assert_eq!(calls, 0);

    let (audible_speech, calls) = stop_with_samples(&two_level_buffer(-70.0, -39.0));
    assert_eq!(audible_speech.text, "transcribed");
    assert_eq!(calls, 1);

    // Loud frames with < MIN_SPEECH_DYNAMIC_DB (4 dB) of p95-p50 spread are steady noise, not speech.
    let (flat, calls) = stop_with_samples(&two_level_buffer(-23.5, -20.0));
    assert_eq!(flat.text, "");
    assert_eq!(calls, 0);

    let (dynamic, calls) = stop_with_samples(&two_level_buffer(-25.0, -20.0));
    assert_eq!(dynamic.text, "transcribed");
    assert_eq!(calls, 1);
}

#[test]
fn punctuation_only_transcripts_are_dropped() {
    let speech = two_level_buffer(-50.0, -20.0);
    for raw in [".", "。", " ,?!… ", "嗯，。", ""] {
        let (transcript, calls) = stop_with_engine(&speech, FakeEngine::ok(raw));
        assert_eq!(calls, 1);
        assert_eq!(
            transcript.text, "",
            "punctuation-only {raw:?} must be empty"
        );
    }
    for raw in ["好的。", "嗯", "OK", "50"] {
        let (transcript, calls) = stop_with_engine(&speech, FakeEngine::ok(raw));
        assert_eq!(calls, 1);
        assert_eq!(transcript.text, raw);
    }
}

#[test]
fn stop_observes_a_capture_error_from_the_last_callback() {
    use super::{TempModelDir, VoiceManager, VoiceModelConfig};
    use crate::voice::{AudioCapture, CaptureBuffer, CaptureStream, VoiceError};

    struct LastCallback(Arc<Mutex<CaptureBuffer>>);
    impl CaptureStream for LastCallback {}
    impl Drop for LastCallback {
        fn drop(&mut self) {
            self.0.lock().unwrap().record_error(VoiceError::new(
                VoiceErrorCode::NoInputDevice,
                "device disconnected",
            ));
        }
    }
    struct Capture;
    impl AudioCapture for Capture {
        fn start(
            &self,
            buffer: Arc<Mutex<CaptureBuffer>>,
        ) -> Result<Box<dyn CaptureStream>, VoiceError> {
            buffer
                .lock()
                .unwrap()
                .push_samples(&two_level_buffer(-70.0, -20.0));
            Ok(Box::new(LastCallback(buffer)))
        }
    }

    let dir = TempModelDir::populated();
    let engine = FakeEngine::ok("incomplete");
    let manager = Arc::new(VoiceManager::new(Arc::new(Capture), engine.clone()));
    manager.set_model_config(VoiceModelConfig::in_dir(dir.path.clone()));
    let started = manager.start().expect("start");
    let err = manager
        .stop(&started.session_id)
        .expect_err("partial recording");
    assert_eq!(err.code, VoiceErrorCode::NoInputDevice);
    assert_eq!(engine.calls.load(Ordering::SeqCst), 0);
    assert_eq!(manager.state().status, VoiceStatus::Idle);
}
