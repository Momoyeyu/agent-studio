use std::ffi::OsString;
use std::path::{Path, PathBuf};

use crate::voice::capture::{
    measure_speech_activity, normalize_rms, rms_dbfs, MAX_RECORDING_SAMPLES, MIN_SPEECH_DYNAMIC_DB,
    MIN_SPEECH_FRAME_DBFS,
};
use crate::voice::types::resolve_model_dir;
use crate::voice::{
    samples_to_ms, CaptureBuffer, VoiceError, VoiceErrorCode, VoiceModelConfig, VoiceStartResult,
    VoiceStateEvent, VoiceTranscript,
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
fn capture_buffer_enforces_120_second_cap_and_normalizes_level() {
    let mut buffer = CaptureBuffer::default();
    buffer.push_samples(&vec![0.1_f32; MAX_RECORDING_SAMPLES - 10]);
    assert!(!buffer.is_cap_reached());
    buffer.push_samples(&vec![0.1_f32; 100]);
    assert_eq!(buffer.sample_count(), MAX_RECORDING_SAMPLES);
    assert!(buffer.is_cap_reached());
    buffer.push_samples(&vec![0.9_f32; 100]);
    assert_eq!(buffer.sample_count(), MAX_RECORDING_SAMPLES);
    assert_eq!(samples_to_ms(MAX_RECORDING_SAMPLES), 120_000);

    assert_eq!(normalize_rms(&[]), 0.0);
    assert_eq!(normalize_rms(&[0.0; 128]), 0.0);
    assert_eq!(normalize_rms(&[1.0; 128]), 1.0);
    let speech = normalize_rms(&[0.1; 128]);
    assert!((0.6..0.7).contains(&speech), "unexpected level: {speech}");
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

    // Loud but perfectly flat (0 dB dynamic range): steady tone, not speech.
    let flat = measure_speech_activity(&vec![0.1_f32; 16_000]);
    assert!(!flat.is_speech);
    assert!((flat.rms_dbfs + 20.0).abs() < 1e-3);
    assert!(flat.dynamic_db().abs() < 1e-3);

    // 10 x 100 ms frames, 7 quiet (-50 dBFS) + 3 loud (-15 dBFS): p50 = -50, p95 = -15 -> speech.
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
    let from_env = resolve_model_dir(Some(OsString::from("/models/sv")), Some(resource));
    assert_eq!(from_env, PathBuf::from("/models/sv"));
    let from_empty_env = resolve_model_dir(Some(OsString::new()), Some(resource));
    assert_eq!(
        from_empty_env,
        resource.join("runtime").join("voice").join("sensevoice")
    );
    let config = VoiceModelConfig::in_dir(from_empty_env);
    assert_eq!(config.num_threads, 4);
    assert_eq!(config.sample_rate, 16_000);
    assert_eq!(config.language, "auto");
    assert!(config.use_itn);
    assert_eq!(config.provider, "cpu");
}
