use std::ffi::OsString;
use std::fmt;
use std::path::{Path, PathBuf};

use serde::Serialize;

use crate::process_util::simplify_verbatim_path;

pub const MODEL_DIR_ENV: &str = "AGENT_STUDIO_VOICE_MODEL_DIR";
pub const DEFAULT_SAMPLE_RATE: u32 = 16_000;
// Single neutral recognizer directory (flat X-ASR offline transducer files + Silero VAD).
// Model-family-agnostic layout contract shared with fetch/stage/packaging; env override unchanged.
const DEFAULT_MODEL_SUBDIR: [&str; 3] = ["runtime", "voice", "asr"];
const DEFAULT_ENCODER_FILE: &str = "encoder.int8.onnx";
const DEFAULT_DECODER_FILE: &str = "decoder.onnx";
const DEFAULT_JOINER_FILE: &str = "joiner.int8.onnx";
const DEFAULT_TOKENS_FILE: &str = "tokens.txt";
const DEFAULT_VAD_FILE: &str = "silero_vad.onnx";
const DEFAULT_NUM_THREADS: i32 = 4;
const DEFAULT_PROVIDER: &str = "cpu";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum VoiceStatus {
    Idle,
    Recording,
    Transcribing,
}

impl VoiceStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Recording => "recording",
            Self::Transcribing => "transcribing",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum VoiceErrorCode {
    PermissionDenied,
    NoInputDevice,
    ModelMissing,
    EngineFailed,
    Busy,
}

impl VoiceErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::PermissionDenied => "permission-denied",
            Self::NoInputDevice => "no-input-device",
            Self::ModelMissing => "model-missing",
            Self::EngineFailed => "engine-failed",
            Self::Busy => "busy",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct VoiceError {
    pub code: VoiceErrorCode,
    pub message: String,
}

impl VoiceError {
    pub fn new(code: VoiceErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn engine_failed(message: impl Into<String>) -> Self {
        Self::new(VoiceErrorCode::EngineFailed, message)
    }

    pub fn busy(message: impl Into<String>) -> Self {
        Self::new(VoiceErrorCode::Busy, message)
    }

    pub fn model_missing(message: impl Into<String>) -> Self {
        Self::new(VoiceErrorCode::ModelMissing, message)
    }
}

impl fmt::Display for VoiceError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}: {}", self.code.as_str(), self.message)
    }
}

impl std::error::Error for VoiceError {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceStartResult {
    pub session_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceTranscript {
    pub session_id: String,
    pub text: String,
    pub duration_ms: u64,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VoiceStateEvent {
    pub session_id: Option<String>,
    pub status: VoiceStatus,
    pub elapsed_ms: u64,
    pub level: f32,
    pub partial_text: String,
    pub error: Option<VoiceError>,
}

impl VoiceStateEvent {
    pub fn idle(session_id: Option<String>, elapsed_ms: u64, error: Option<VoiceError>) -> Self {
        Self {
            session_id,
            status: VoiceStatus::Idle,
            elapsed_ms,
            level: 0.0,
            partial_text: String::new(),
            error,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct VoiceModelConfig {
    pub model_dir: PathBuf,
    pub encoder_file: String,
    pub decoder_file: String,
    pub joiner_file: String,
    pub tokens_file: String,
    pub vad_file: String,
    pub sample_rate: u32,
    pub num_threads: i32,
    pub provider: String,
}

impl VoiceModelConfig {
    pub fn resolve(resource_dir: Option<&Path>) -> Self {
        Self::in_dir(resolve_model_dir(
            std::env::var_os(MODEL_DIR_ENV),
            resource_dir,
        ))
    }

    pub fn in_dir(model_dir: PathBuf) -> Self {
        Self {
            model_dir,
            encoder_file: DEFAULT_ENCODER_FILE.to_string(),
            decoder_file: DEFAULT_DECODER_FILE.to_string(),
            joiner_file: DEFAULT_JOINER_FILE.to_string(),
            tokens_file: DEFAULT_TOKENS_FILE.to_string(),
            vad_file: DEFAULT_VAD_FILE.to_string(),
            sample_rate: DEFAULT_SAMPLE_RATE,
            num_threads: DEFAULT_NUM_THREADS,
            provider: DEFAULT_PROVIDER.to_string(),
        }
    }

    pub fn encoder_path(&self) -> PathBuf {
        self.model_dir.join(&self.encoder_file)
    }

    pub fn decoder_path(&self) -> PathBuf {
        self.model_dir.join(&self.decoder_file)
    }

    pub fn joiner_path(&self) -> PathBuf {
        self.model_dir.join(&self.joiner_file)
    }

    pub fn tokens_path(&self) -> PathBuf {
        self.model_dir.join(&self.tokens_file)
    }

    pub fn vad_path(&self) -> PathBuf {
        self.model_dir.join(&self.vad_file)
    }

    // Checks the pinned recognizer set (transducer encoder/decoder/joiner + tokens); the Silero VAD
    // stays optional (absence degrades to the energy gate). X-ASR has no ITN/language knobs here
    // (no ITN pass is configured: spoken digits may appear as words).
    pub fn check_files(&self) -> Result<(), VoiceError> {
        for path in [
            self.encoder_path(),
            self.decoder_path(),
            self.joiner_path(),
            self.tokens_path(),
        ] {
            if !path.is_file() {
                return Err(VoiceError::model_missing(format!(
                    "Voice model file missing: {}",
                    path.display()
                )));
            }
            std::fs::File::open(&path).map_err(|error| {
                VoiceError::model_missing(format!(
                    "Voice model file unreadable ({}): {error}",
                    path.display()
                ))
            })?;
        }
        Ok(())
    }
}

pub(crate) fn resolve_model_dir(
    env_override: Option<OsString>,
    resource_dir: Option<&Path>,
) -> PathBuf {
    if let Some(dir) = env_override.filter(|value| !value.is_empty()) {
        return simplify_verbatim_path(PathBuf::from(dir));
    }
    let Some(resource_dir) = resource_dir else {
        return DEFAULT_MODEL_SUBDIR.iter().collect();
    };
    simplify_verbatim_path(
        DEFAULT_MODEL_SUBDIR
            .iter()
            .fold(resource_dir.to_path_buf(), |dir, part| dir.join(part)),
    )
}
