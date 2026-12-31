use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};

use cpal::ErrorKind;

use super::{harness_with, FakeCapture, FakeEngine};
use crate::voice::capture::{
    map_cpal_error, measure_speech_activity, normalize_rms, record_stream_error, rms_dbfs,
    TransientErrorWindow, MIN_SPEECH_DYNAMIC_DB, MIN_SPEECH_FRAME_DBFS,
};
use crate::voice::types::resolve_model_dir;
use crate::voice::{
    samples_to_ms, CaptureBuffer, OfflineAsrEngine, SpeechDetector, VoiceEngine, VoiceError,
    VoiceErrorCode, VoiceModelConfig, VoiceStartResult, VoiceStateEvent, VoiceTranscript,
};

#[test]
fn contract_types_serialize_with_camel_case_and_kebab_case() {
    let state = serde_json::to_value(VoiceStateEvent::idle(
        Some("voice-1".into()),
        1_250,
        Some(VoiceError::new(VoiceErrorCode::PermissionDenied, "denied")),
    ))
    .expect("json");
    assert_eq!(
        state,
        serde_json::json!({
            "sessionId": "voice-1",
            "status": "idle",
            "elapsedMs": 1_250,
            "level": 0.0,
            "partialText": "",
            "error": { "code": "permission-denied", "message": "denied" },
        })
    );
    let recording = serde_json::to_value(VoiceStateEvent {
        session_id: Some("voice-1".into()),
        status: crate::voice::VoiceStatus::Recording,
        elapsed_ms: 900,
        level: 0.5,
        partial_text: "你好".into(),
        error: None,
    })
    .expect("json");
    assert_eq!(
        recording,
        serde_json::json!({
            "sessionId": "voice-1",
            "status": "recording",
            "elapsedMs": 900,
            "level": 0.5,
            "partialText": "你好",
            "error": null,
        })
    );
    let start = serde_json::to_value(VoiceStartResult {
        session_id: "voice-2".into(),
    })
    .expect("json");
    assert_eq!(start, serde_json::json!({ "sessionId": "voice-2" }));
    let transcript = serde_json::to_value(VoiceTranscript {
        session_id: "voice-2".into(),
        text: "你好".into(),
        duration_ms: 2_000,
        elapsed_ms: 310,
    })
    .expect("json");
    assert_eq!(
        transcript,
        serde_json::json!({
            "sessionId": "voice-2",
            "text": "你好",
            "durationMs": 2_000,
            "elapsedMs": 310,
        })
    );
    let codes = [
        VoiceErrorCode::PermissionDenied,
        VoiceErrorCode::NoInputDevice,
        VoiceErrorCode::ModelMissing,
        VoiceErrorCode::EngineFailed,
        VoiceErrorCode::Busy,
    ];
    let serialized: Vec<String> = codes
        .iter()
        .map(|code| {
            serde_json::to_value(code)
                .expect("json")
                .as_str()
                .expect("str")
                .to_string()
        })
        .collect();
    assert_eq!(
        serialized,
        [
            "permission-denied",
            "no-input-device",
            "model-missing",
            "engine-failed",
            "busy"
        ]
    );
}

#[test]
fn capture_buffer_keeps_appending_past_two_minutes_and_normalizes_level() {
    let ten_minutes = 10 * 60 * 16_000;
    let mut buffer = CaptureBuffer::default();
    let block = vec![0.1_f32; 16_000];
    for _ in 0..(ten_minutes / block.len()) {
        buffer.push_samples(&block);
    }
    buffer.push_samples(&[]);
    assert_eq!(buffer.sample_count(), ten_minutes);
    assert_eq!(buffer.retained_samples(), ten_minutes);
    assert_eq!(samples_to_ms(buffer.sample_count()), 600_000);
    assert!(buffer.failure().is_none());

    assert_eq!(normalize_rms(&[]), 0.0);
    assert_eq!(normalize_rms(&[0.0; 128]), 0.0);
    assert_eq!(normalize_rms(&[1.0; 128]), 1.0);
    let speech = normalize_rms(&[0.1; 128]);
    assert!((0.6..0.7).contains(&speech), "unexpected level: {speech}");
}

#[test]
fn discard_before_bounds_retained_pcm_while_keeping_absolute_offsets() {
    let mut buffer = CaptureBuffer::default();
    buffer.push_samples(&[1.0, 2.0, 3.0, 4.0]);
    buffer.discard_before(2);
    assert_eq!(buffer.sample_count(), 4);
    assert_eq!(buffer.retained_samples(), 2);

    buffer.push_samples(&[5.0, 6.0]);
    let mut copied = Vec::new();
    buffer.copy_range(&mut copied, 2, 6);
    assert_eq!(copied, [3.0, 4.0, 5.0, 6.0]);

    // Rewinding below what was already dropped is a no-op; overshooting clamps to the end.
    buffer.discard_before(1);
    assert_eq!(buffer.retained_samples(), 4);
    buffer.discard_before(100);
    assert_eq!(buffer.sample_count(), 6);
    assert_eq!(buffer.retained_samples(), 0);
    buffer.push_samples(&[7.0]);
    assert_eq!(buffer.sample_count(), 7);
    assert_eq!(buffer.retained_samples(), 1);
    assert_eq!(buffer.take_samples(), [7.0]);
    assert_eq!(buffer.retained_samples(), 0);
}

#[test]
fn speech_activity_reports_dbfs_levels_and_rejects_flat_buffers() {
    assert!((rms_dbfs(&[0.1; 1_600]) + 20.0).abs() < 1e-3);
    assert!(rms_dbfs(&[]) <= -179.0);
    assert!(rms_dbfs(&[0.0; 1_600]) <= -179.0);

    let empty = measure_speech_activity(&[]);
    assert!(!empty.is_speech);
    assert_eq!(empty.dynamic_db(), 0.0);

    let silence = measure_speech_activity(&vec![0.0_f32; 16_000]);
    assert!(!silence.is_speech);
    assert_eq!(silence.dynamic_db(), 0.0);

    let flat = measure_speech_activity(&vec![0.1_f32; 16_000]);
    assert!(!flat.is_speech);
    assert!((flat.rms_dbfs + 20.0).abs() < 1e-3);
    assert!(flat.dynamic_db().abs() < 1e-3);

    let bursty: Vec<f32> = (0..10)
        .flat_map(|i| {
            let amp = if i % 3 == 2 { 0.1778_f32 } else { 0.003_162_3 };
            std::iter::repeat_n(amp, 1_600)
        })
        .collect();
    let speech = measure_speech_activity(&bursty);
    assert!(speech.is_speech);
    assert!((speech.frame_p50_dbfs + 50.0).abs() < 0.1);
    assert!((speech.frame_p95_dbfs + 15.0).abs() < 0.1);
    assert!(speech.frame_p95_dbfs >= MIN_SPEECH_FRAME_DBFS);
    assert!(speech.dynamic_db() >= MIN_SPEECH_DYNAMIC_DB);
}

#[test]
fn model_dir_prefers_env_override_then_resource_dir() {
    let resource = Path::new("/opt/Agent Studio/resources");
    let from_env = resolve_model_dir(Some(OsString::from("/models/asr")), Some(resource));
    assert_eq!(from_env, PathBuf::from("/models/asr"));
    let from_empty_env = resolve_model_dir(Some(OsString::new()), Some(resource));
    assert_eq!(
        from_empty_env,
        resource.join("runtime").join("voice").join("asr")
    );
    let config = VoiceModelConfig::in_dir(from_empty_env);
    assert_eq!(config.num_threads, 4);
    assert_eq!(config.sample_rate, 16_000);
    assert_eq!(config.provider, "cpu");
    assert_eq!(config.vad_file, "silero_vad.onnx");
    assert_eq!(config.vad_path(), config.model_dir.join("silero_vad.onnx"));
    assert_eq!(config.encoder_file, "encoder.int8.onnx");
    assert_eq!(config.decoder_file, "decoder.onnx");
    assert_eq!(config.joiner_file, "joiner.int8.onnx");
    assert_eq!(
        config.encoder_path(),
        config.model_dir.join("encoder.int8.onnx")
    );
    assert_eq!(config.decoder_path(), config.model_dir.join("decoder.onnx"));
    assert_eq!(
        config.joiner_path(),
        config.model_dir.join("joiner.int8.onnx")
    );
    assert_eq!(config.tokens_path(), config.model_dir.join("tokens.txt"));
}

#[test]
fn check_files_requires_the_flat_transducer_set_but_not_the_optional_vad() {
    let dir = super::TempModelDir::populated();
    let config = VoiceModelConfig::in_dir(dir.path.clone());
    assert!(config.check_files().is_ok());
    for required in [
        config.encoder_path(),
        config.decoder_path(),
        config.joiner_path(),
        config.tokens_path(),
    ] {
        let backup = std::fs::read(&required).expect("read stub");
        std::fs::remove_file(&required).expect("remove stub");
        assert_eq!(
            config.check_files().map_err(|e| e.code),
            Err(VoiceErrorCode::ModelMissing),
            "missing {}",
            required.display()
        );
        std::fs::write(&required, backup).expect("restore stub");
    }
    std::fs::remove_file(config.vad_path()).expect("remove vad stub");
    assert!(
        config.check_files().is_ok(),
        "a missing silero_vad.onnx must degrade to the energy gate, not block voice start"
    );
}

struct VadProbingEngine {
    vad: OfflineAsrEngine,
    decode: Arc<FakeEngine>,
}

impl VoiceEngine for VadProbingEngine {
    fn transcribe(&self, config: &VoiceModelConfig, samples: &[f32]) -> Result<String, VoiceError> {
        self.decode.transcribe(config, samples)
    }

    fn create_speech_detector(&self, config: &VoiceModelConfig) -> Option<Box<dyn SpeechDetector>> {
        self.vad.create_speech_detector(config)
    }

    fn try_transcribe(
        &self,
        _config: &VoiceModelConfig,
        _samples: &[f32],
    ) -> Result<Option<String>, VoiceError> {
        Ok(None)
    }
}

#[test]
fn missing_or_corrupt_vad_model_degrades_to_energy_gate_without_failing_voice() {
    for case in ["missing", "truncated", "garbage"] {
        let capture = FakeCapture::ok();
        let decode = FakeEngine::ok("fallback transcript");
        let engine = Arc::new(VadProbingEngine {
            vad: OfflineAsrEngine::default(),
            decode: Arc::clone(&decode),
        });
        let (manager, _events, dir) = harness_with(Arc::clone(&capture), engine);
        let config = VoiceModelConfig::in_dir(dir.path.clone());
        match case {
            "missing" => std::fs::remove_file(config.vad_path()).expect("remove vad"),
            "truncated" => std::fs::write(config.vad_path(), [0x08, 0x01]).expect("truncate vad"),
            _ => std::fs::write(config.vad_path(), vec![0x5a; 4_096]).expect("corrupt vad"),
        }
        assert!(
            OfflineAsrEngine::default()
                .create_speech_detector(&config)
                .is_none(),
            "{case}: unusable VAD must report None so the caller falls back"
        );

        let started = manager.start().expect("start must succeed without VAD");
        capture.push_audio(16_000);
        let transcript = manager
            .stop(&started.session_id)
            .expect("stop must succeed");
        assert_eq!(transcript.text, "fallback transcript", "{case}");
        assert_eq!(decode.calls.load(Ordering::SeqCst), 1, "{case}");

        let started = manager.start().expect("restart must succeed");
        capture.push_samples(&vec![0.0; 16_000]);
        let transcript = manager.stop(&started.session_id).expect("stop silence");
        assert_eq!(
            transcript.text, "",
            "{case}: energy gate must still block silence"
        );
        assert_eq!(decode.calls.load(Ordering::SeqCst), 1, "{case}");
    }
}

struct StaticPieceDecoder;

impl crate::voice::engine::NativeDecoder for StaticPieceDecoder {
    fn decode_piece(
        &self,
        _samples: &[f32],
        hotwords_payload: Option<&str>,
    ) -> Result<String, VoiceError> {
        assert!(hotwords_payload.is_none());
        Ok("片段。".into())
    }
}

// Lifecycle contract at the manager level (RSS-study pin): recognizer creation stays == 1 across
// many real start/stop sessions (config toggles simulated between sessions; factory model-free).
#[test]
fn persistent_recognizer_is_created_once_across_manager_sessions() {
    use std::sync::atomic::AtomicUsize;

    let creations = Arc::new(AtomicUsize::new(0));
    let creations_c = Arc::clone(&creations);
    let factory: Arc<crate::voice::engine::DecoderFactory> = Arc::new(move |_config, _profile| {
        creations_c.fetch_add(1, Ordering::SeqCst);
        Ok(Box::new(StaticPieceDecoder) as Box<dyn crate::voice::engine::NativeDecoder>)
    });
    let engine = Arc::new(OfflineAsrEngine::with_factory_for_test(
        crate::voice::engine::DecodeProfile::default(),
        factory,
    ));
    let capture = FakeCapture::ok();
    let (manager, _events, dir) =
        harness_with(Arc::clone(&capture), engine.clone() as Arc<dyn VoiceEngine>);
    assert_eq!(creations.load(Ordering::SeqCst), 0, "lazy at construction");
    for _session in 0..4 {
        let started = manager.start().expect("start");
        capture.push_audio(16_000);
        let transcript = manager.stop(&started.session_id).expect("stop");
        assert_eq!(transcript.text, "片段。");
        engine.prewarm(&VoiceModelConfig::in_dir(dir.path.clone()));
    }
    assert_eq!(
        creations.load(Ordering::SeqCst),
        1,
        "one persistent recognizer across all sessions (no per-session recreate/idle-unload)"
    );
}

fn feed_runtime_errors(kinds: &[ErrorKind], offsets_ms: &[u64]) -> CaptureBuffer {
    let start = Instant::now();
    let mut buffer = CaptureBuffer::default();
    let mut transients = TransientErrorWindow::default();
    for (kind, offset) in kinds.iter().zip(offsets_ms) {
        record_stream_error(
            &mut buffer,
            &mut transients,
            &cpal::Error::new(*kind),
            start + Duration::from_millis(*offset),
        );
    }
    buffer
}

#[test]
fn single_startup_xrun_is_invisible_to_the_recording() {
    let mut buffer = feed_runtime_errors(&[ErrorKind::Xrun], &[0]);
    buffer.push_samples(&[0.1; 1_600]);
    assert!(buffer.failure().is_none());
    assert_eq!(buffer.sample_count(), 1_600);
}

#[test]
fn nine_transient_errors_within_two_seconds_do_not_fail() {
    let offsets: Vec<u64> = (0..9).map(|i| i * 200).collect();
    let buffer = feed_runtime_errors(&[ErrorKind::Xrun; 9], &offsets);
    assert!(buffer.failure().is_none());
}

#[test]
fn tenth_transient_error_within_two_seconds_latches_engine_failed() {
    let offsets: Vec<u64> = (0..10).map(|i| i * 200).collect();
    let buffer = feed_runtime_errors(&[ErrorKind::Xrun; 10], &offsets);
    let error = buffer.failure().expect("sustained starvation must fail");
    assert_eq!(error.code, VoiceErrorCode::EngineFailed);
}

#[test]
fn starvation_counts_the_last_ten_errors_across_window_boundaries() {
    let offsets = [
        0, 1500, 1600, 1700, 1800, 1900, 2000, 2100, 2200, 2300, 2400,
    ];
    let buffer = feed_runtime_errors(&[ErrorKind::Xrun; 11], &offsets);
    assert_eq!(
        buffer.failure().map(|e| e.code),
        Some(VoiceErrorCode::EngineFailed)
    );
}

#[test]
fn transient_window_excludes_an_error_exactly_two_seconds_old() {
    let offsets = [0, 1200, 1300, 1400, 1500, 1600, 1700, 1800, 1900, 2000];
    assert!(feed_runtime_errors(&[ErrorKind::Xrun; 10], &offsets)
        .failure()
        .is_none());
}

#[test]
fn transient_errors_spread_beyond_two_seconds_never_latch() {
    let offsets: Vec<u64> = (0..10).map(|i| i * 1_900).collect();
    let buffer = feed_runtime_errors(&[ErrorKind::Xrun; 10], &offsets);
    assert!(buffer.failure().is_none());
}

#[test]
fn device_changed_and_device_busy_are_transient_at_runtime() {
    let buffer = feed_runtime_errors(
        &[ErrorKind::DeviceChanged, ErrorKind::DeviceBusy],
        &[0, 100],
    );
    assert!(buffer.failure().is_none());
}

#[test]
fn fatal_runtime_errors_latch_immediately_with_mapped_codes() {
    for (kind, expected) in [
        (ErrorKind::DeviceNotAvailable, VoiceErrorCode::NoInputDevice),
        (ErrorKind::StreamInvalidated, VoiceErrorCode::NoInputDevice),
        (
            ErrorKind::PermissionDenied,
            VoiceErrorCode::PermissionDenied,
        ),
    ] {
        let buffer = feed_runtime_errors(&[kind], &[0]);
        let error = buffer.failure().expect("fatal error must latch");
        assert_eq!(error.code, expected, "{kind:?}");
    }
}

#[test]
fn build_time_mapping_still_treats_device_changed_as_no_input_device() {
    let error = map_cpal_error(&cpal::Error::new(ErrorKind::DeviceChanged));
    assert_eq!(error.code, VoiceErrorCode::NoInputDevice);
}

// End-to-end hint plumbing (no recorder<->engine coupling): worker-drained detector segment ends
// reach the engine for commit decodes, and Stop forwards recorder-relative tail coordinates.
#[test]
fn worker_drained_boundary_hints_reach_engine_and_stop_decode() {
    use crate::voice::vad::SpeechDetector;
    use crate::voice::{DecodeHints, DEFAULT_SAMPLE_RATE};
    use std::sync::Mutex;

    struct FixedBoundaryDetector {
        fed: usize,
        pending: Vec<usize>,
    }

    impl SpeechDetector for FixedBoundaryDetector {
        fn accept(&mut self, start: usize, samples: &[f32]) -> bool {
            self.fed = self.fed.max(start + samples.len());
            self.fed >= 8_000
        }
        fn finish(&mut self) -> bool {
            self.fed >= 8_000
        }
        fn backend(&self) -> &'static str {
            "fixed"
        }
        fn summary(&self) -> String {
            format!("fed={}", self.fed)
        }
        fn take_pause_boundaries(&mut self) -> Vec<usize> {
            let ready: Vec<usize> = self
                .pending
                .iter()
                .copied()
                .filter(|&b| b <= self.fed)
                .collect();
            self.pending.retain(|&b| b > self.fed);
            ready
        }
    }

    struct RecordedCall {
        blocking: bool,
        base: Option<usize>,
        ends: Vec<usize>,
    }

    #[derive(Default)]
    struct HintSpyState {
        calls: Mutex<Vec<RecordedCall>>,
    }

    struct HintSpyEngine {
        boundary: usize,
        state: Arc<HintSpyState>,
    }

    impl HintSpyEngine {
        fn record(&self, blocking: bool, hints: &DecodeHints) {
            self.state
                .calls
                .lock()
                .expect("spy calls")
                .push(RecordedCall {
                    blocking,
                    base: hints.base_offset,
                    ends: hints.boundary_ends.clone(),
                });
        }
    }

    impl VoiceEngine for HintSpyEngine {
        fn transcribe(&self, _: &VoiceModelConfig, _: &[f32]) -> Result<String, VoiceError> {
            Ok("停止句。".into())
        }

        fn transcribe_with_hints(
            &self,
            _: &VoiceModelConfig,
            _: &[f32],
            hints: &DecodeHints,
        ) -> Result<String, VoiceError> {
            self.record(true, hints);
            Ok("停止句。".into())
        }

        fn try_transcribe_with_hints(
            &self,
            _: &VoiceModelConfig,
            _: &[f32],
            hints: &DecodeHints,
        ) -> Result<Option<String>, VoiceError> {
            self.record(false, hints);
            Ok(Some("已提交句。".into()))
        }

        fn create_speech_detector(&self, _: &VoiceModelConfig) -> Option<Box<dyn SpeechDetector>> {
            Some(Box::new(FixedBoundaryDetector {
                fed: 0,
                pending: vec![self.boundary],
            }))
        }
    }

    let rate = DEFAULT_SAMPLE_RATE as usize;
    let boundary = 15 * rate;
    let state = Arc::new(HintSpyState::default());
    let engine = Arc::new(HintSpyEngine {
        boundary,
        state: Arc::clone(&state),
    });
    let capture = FakeCapture::ok();
    let (manager, _events, _dir) =
        harness_with(Arc::clone(&capture), engine as Arc<dyn VoiceEngine>);
    let started = manager.start().expect("start");
    capture.push_audio(18 * rate);
    let reached = super::wait_until(Duration::from_secs(3), || {
        state
            .calls
            .lock()
            .expect("spy calls")
            .iter()
            .any(|call| !call.blocking && call.base == Some(0) && call.ends.contains(&boundary))
    });
    assert!(
        reached,
        "worker-drained boundary hint must reach engine commit decode"
    );
    capture.push_audio(rate);
    let transcript = manager.stop(&started.session_id).expect("stop");
    assert!(transcript.text.ends_with("停止句。"), "{}", transcript.text);
    let stop_calls: Vec<_> = state
        .calls
        .lock()
        .expect("spy calls")
        .iter()
        .filter(|call| call.blocking)
        .map(|call| (call.base, call.ends.clone()))
        .collect();
    assert_eq!(stop_calls.len(), 1);
    assert_eq!(stop_calls[0].0, Some(boundary));
    assert!(stop_calls[0].1.contains(&boundary));
}
