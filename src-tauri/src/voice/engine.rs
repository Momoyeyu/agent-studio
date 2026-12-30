use std::path::Path;
use std::sync::{Mutex, MutexGuard, TryLockError};

use sherpa_onnx::{
    OfflineModelConfig, OfflineRecognizer, OfflineRecognizerConfig, OfflineSenseVoiceModelConfig,
};

use super::capture::split_at_pauses;
use super::cleanup::join_segments;
use super::types::{VoiceError, VoiceModelConfig, DEFAULT_SAMPLE_RATE};
use super::vad::{SileroVadDetector, SpeechDetector};

pub trait VoiceEngine: Send + Sync {
    fn transcribe(&self, config: &VoiceModelConfig, samples: &[f32]) -> Result<String, VoiceError>;

    fn prewarm(&self, _config: &VoiceModelConfig) {}

    fn create_speech_detector(
        &self,
        _config: &VoiceModelConfig,
    ) -> Option<Box<dyn SpeechDetector>> {
        None
    }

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
    let mut text = String::new();
    for phrase in split_at_pauses(samples) {
        let stream = recognizer.create_stream();
        stream.accept_waveform(config.sample_rate as i32, phrase);
        recognizer.decode(&stream);
        if let Some(result) = stream.get_result() {
            text = join_segments(&text, result.text.trim());
        }
    }
    Ok(text)
}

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
    fn only_long_internal_pauses_split_phrases_without_dropping_samples() {
        let second = DEFAULT_SAMPLE_RATE as usize;
        let mut audio = vec![0.0; 10 * second + 17];
        audio[..second].fill(0.005);
        audio[2 * second..3 * second].fill(0.02);
        audio[3 * second + second / 2..5 * second].fill(0.02);
        audio[5 * second..7 * second].fill(0.0001);
        audio[7 * second..8 * second].fill(0.02);
        audio[9 * second..].fill(0.005);
        let parts: Vec<_> = split_at_pauses(&audio).collect();
        assert_eq!(parts, [&audio[..6 * second], &audio[6 * second..]]);
        assert_eq!(split_at_pauses(&audio[..7 * second]).count(), 1);
    }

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
