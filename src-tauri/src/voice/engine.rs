use std::path::Path;
use std::sync::{Mutex, MutexGuard};

use sherpa_onnx::{
    OfflineModelConfig, OfflineRecognizer, OfflineRecognizerConfig, OfflineSenseVoiceModelConfig,
};

use super::types::{VoiceError, VoiceModelConfig, DEFAULT_SAMPLE_RATE};

pub trait VoiceEngine: Send + Sync {
    fn transcribe(&self, config: &VoiceModelConfig, samples: &[f32]) -> Result<String, VoiceError>;
}

#[derive(Default)]
pub struct SenseVoiceEngine {
    recognizer: Mutex<Option<OfflineRecognizer>>,
}

impl SenseVoiceEngine {
    fn lock(&self) -> MutexGuard<'_, Option<OfflineRecognizer>> {
        self.recognizer
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    // Cold load takes ~300 ms, so the recognizer is built on the first transcription and reused.
    // A failed load leaves `None` behind so a later attempt retries instead of staying wedged.
    fn ensure_loaded(
        &self,
        config: &VoiceModelConfig,
    ) -> Result<MutexGuard<'_, Option<OfflineRecognizer>>, VoiceError> {
        let mut guard = self.lock();
        if guard.is_some() {
            return Ok(guard);
        }
        if config.sample_rate != DEFAULT_SAMPLE_RATE {
            return Err(VoiceError::engine_failed(format!(
                "Unsupported voice sample rate: {}",
                config.sample_rate
            )));
        }
        config.check_files()?;
        let recognizer = OfflineRecognizer::create(&build_recognizer_config(config))
            .ok_or_else(|| VoiceError::engine_failed("SenseVoice 模型加载失败"))?;
        *guard = Some(recognizer);
        Ok(guard)
    }
}

impl VoiceEngine for SenseVoiceEngine {
    fn transcribe(&self, config: &VoiceModelConfig, samples: &[f32]) -> Result<String, VoiceError> {
        let guard = self.ensure_loaded(config)?;
        let Some(recognizer) = guard.as_ref() else {
            return Err(VoiceError::engine_failed("SenseVoice 识别器未初始化"));
        };
        let stream = recognizer.create_stream();
        stream.accept_waveform(config.sample_rate as i32, samples);
        recognizer.decode(&stream);
        let Some(result) = stream.get_result() else {
            return Ok(String::new());
        };
        Ok(result.text.trim().to_string())
    }
}

// `feat_config` stays at its `Default` (16 kHz / 80-dim fbank), pinned by the `sample_rate` check
// in `ensure_loaded`; `sherpa-onnx` does not re-export `sys::FeatureConfig`.
fn build_recognizer_config(config: &VoiceModelConfig) -> OfflineRecognizerConfig {
    OfflineRecognizerConfig {
        model_config: OfflineModelConfig {
            sense_voice: OfflineSenseVoiceModelConfig {
                model: Some(path_string(&config.model_path())),
                language: Some(config.language.clone()),
                use_itn: config.use_itn,
            },
            tokens: Some(path_string(&config.tokens_path())),
            num_threads: config.num_threads,
            provider: Some(config.provider.clone()),
            ..OfflineModelConfig::default()
        },
        ..OfflineRecognizerConfig::default()
    }
}

fn path_string(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}
