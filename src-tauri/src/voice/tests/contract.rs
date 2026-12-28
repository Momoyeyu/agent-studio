use std::ffi::OsString;
use std::path::{Path, PathBuf};

use crate::voice::capture::{normalize_rms, MAX_RECORDING_SAMPLES};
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
            "error": { "code": "permission-denied", "message": "denied" },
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
