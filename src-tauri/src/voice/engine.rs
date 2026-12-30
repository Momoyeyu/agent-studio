use std::path::Path;
use std::sync::{Mutex, MutexGuard, TryLockError};

use sherpa_onnx::{
    OfflineModelConfig, OfflineRecognizer, OfflineRecognizerConfig, OfflineSenseVoiceModelConfig,
};

use super::types::{VoiceError, VoiceModelConfig, DEFAULT_SAMPLE_RATE};
use super::vad::{SileroVadDetector, SpeechDetector};

pub trait VoiceEngine: Send + Sync {
    fn transcribe(&self, config: &VoiceModelConfig, samples: &[f32]) -> Result<String, VoiceError>;

    // Best-effort background model load; failures stay silent here so `transcribe` retries and
    // reports them.
    fn prewarm(&self, _config: &VoiceModelConfig) {}

    // Per-session speech detector for the live partial and Stop gates. `None` falls back to the
    // model-free energy detector.
    fn create_speech_detector(
        &self,
        _config: &VoiceModelConfig,
    ) -> Option<Box<dyn SpeechDetector>> {
        None
    }

    // Non-blocking decode for live partials: `Ok(None)` means the engine is busy, so the caller
    // skips this partial instead of queueing behind another decode.
    fn try_transcribe(
        &self,
        config: &VoiceModelConfig,
        samples: &[f32],
    ) -> Result<Option<String>, VoiceError> {
        self.transcribe(config, samples).map(Some)
    }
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

    // Cold load takes ~420 ms, so the recognizer is built on `prewarm` or first transcription and
    // reused. A failed load leaves `None` behind so a later attempt retries instead of wedging.
    fn load_if_needed(
        &self,
        slot: &mut Option<OfflineRecognizer>,
        config: &VoiceModelConfig,
    ) -> Result<(), VoiceError> {
        if slot.is_some() {
            return Ok(());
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
        *slot = Some(recognizer);
        Ok(())
    }
}

impl VoiceEngine for SenseVoiceEngine {
    fn transcribe(&self, config: &VoiceModelConfig, samples: &[f32]) -> Result<String, VoiceError> {
        let mut guard = self.lock();
        self.load_if_needed(&mut guard, config)?;
        decode(&guard, config, samples)
    }

    fn prewarm(&self, config: &VoiceModelConfig) {
        let mut guard = self.lock();
        let _ = self.load_if_needed(&mut guard, config);
    }

    fn create_speech_detector(&self, config: &VoiceModelConfig) -> Option<Box<dyn SpeechDetector>> {
        let detector = SileroVadDetector::create(config);
        if detector.is_none() {
            eprintln!(
                "[voice] silero vad unavailable ({}); falling back to energy gate",
                config.vad_path().display()
            );
        }
        detector.map(|detector| Box::new(detector) as Box<dyn SpeechDetector>)
    }

    fn try_transcribe(
        &self,
        config: &VoiceModelConfig,
        samples: &[f32],
    ) -> Result<Option<String>, VoiceError> {
        let mut guard = match self.recognizer.try_lock() {
            Ok(guard) => guard,
            Err(TryLockError::WouldBlock) => return Ok(None),
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
        };
        self.load_if_needed(&mut guard, config)?;
        decode(&guard, config, samples).map(Some)
    }
}

fn decode(
    slot: &Option<OfflineRecognizer>,
    config: &VoiceModelConfig,
    samples: &[f32],
) -> Result<String, VoiceError> {
    let Some(recognizer) = slot.as_ref() else {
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

// `feat_config` stays at its `Default` (16 kHz / 80-dim fbank), pinned by the `sample_rate` check
// in `load_if_needed`; `sherpa-onnx` does not re-export `sys::FeatureConfig`.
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::voice::types::VoiceErrorCode;

    #[test]
    fn try_transcribe_skips_while_recognizer_is_busy() {
        let engine = SenseVoiceEngine::default();
        let config = VoiceModelConfig::in_dir(Path::new("/nonexistent").to_path_buf());
        let _busy = engine.lock();
        let result = engine
            .try_transcribe(&config, &[0.0; 16])
            .expect("busy is not an error");
        assert_eq!(result, None);
    }

    #[test]
    fn failed_prewarm_leaves_engine_retryable() {
        let engine = SenseVoiceEngine::default();
        let config = VoiceModelConfig::in_dir(Path::new("/nonexistent").to_path_buf());
        engine.prewarm(&config);
        assert!(engine.lock().is_none());
        let error = engine
            .transcribe(&config, &[0.0; 16])
            .expect_err("missing model must still report an error");
        assert_eq!(error.code, VoiceErrorCode::ModelMissing);
    }
}
