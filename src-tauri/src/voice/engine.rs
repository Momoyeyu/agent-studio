use std::sync::{Arc, Mutex, MutexGuard, TryLockError};

use sherpa_onnx::{
    OfflineModelConfig, OfflineRecognizer, OfflineRecognizerConfig, OfflineStream,
    OfflineTransducerModelConfig,
};

pub use super::slice_guard::DecodeHints;
use super::slice_guard::{self, check_hard_native_input, check_policy_chunk};
use super::types::{VoiceError, VoiceModelConfig, DEFAULT_SAMPLE_RATE};
use super::vad::{SileroVadDetector, SpeechDetector};

/// Modified-beam-search width used when hotword boosting is active (Q3a frozen spec, #17).
pub(super) const MAX_ACTIVE_PATHS: i32 = 4;

/// Internal/benchmark-only decode profile knobs (fixed per engine instance; never switched at
/// runtime and not exposed through settings/UI/IPC).
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum DecodeMode {
    ModifiedBeamSearch,
    Greedy,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) struct DecodeProfile {
    pub(super) mode: DecodeMode,
    /// Boost passed to recognizer config; applies only when per-stream hotwords are supplied.
    pub(super) hotword_score: f32,
}

impl Default for DecodeProfile {
    fn default() -> Self {
        Self {
            mode: DecodeMode::ModifiedBeamSearch,
            hotword_score: 0.0,
        }
    }
}

pub trait VoiceEngine: Send + Sync {
    fn transcribe(&self, config: &VoiceModelConfig, samples: &[f32]) -> Result<String, VoiceError>;

    /// Decode with recording context (boundary hints from recorder detector); defaults to the
    /// hint-agnostic entry so scripted/test engines need no changes.
    fn transcribe_with_hints(
        &self,
        config: &VoiceModelConfig,
        samples: &[f32],
        _hints: &DecodeHints,
    ) -> Result<String, VoiceError> {
        self.transcribe(config, samples)
    }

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

    /// Non-blocking decode with recording context (see [`Self::transcribe_with_hints`]).
    fn try_transcribe_with_hints(
        &self,
        config: &VoiceModelConfig,
        samples: &[f32],
        _hints: &DecodeHints,
    ) -> Result<Option<String>, VoiceError> {
        self.try_transcribe(config, samples)
    }
}

/// Engine-internal decode seam for one bounded PCM piece (prevents leaking sherpa state into
/// lifecycle tests and keeps stream creation uniform).
pub(super) trait NativeDecoder: Send + Sync {
    fn decode_piece(
        &self,
        samples: &[f32],
        hotwords_payload: Option<&str>,
    ) -> Result<String, VoiceError>;
}

struct SherpaOfflineDecoder {
    recognizer: OfflineRecognizer,
}

impl SherpaOfflineDecoder {
    fn create(config: &VoiceModelConfig, profile: DecodeProfile) -> Result<Self, VoiceError> {
        let decoding_method = match profile.mode {
            DecodeMode::ModifiedBeamSearch => "modified_beam_search",
            DecodeMode::Greedy => "greedy_search",
        };
        let cfg = OfflineRecognizerConfig {
            model_config: OfflineModelConfig {
                transducer: OfflineTransducerModelConfig {
                    encoder: Some(path_string(&config.encoder_path())),
                    decoder: Some(path_string(&config.decoder_path())),
                    joiner: Some(path_string(&config.joiner_path())),
                },
                tokens: Some(path_string(&config.tokens_path())),
                num_threads: config.num_threads,
                provider: Some(config.provider.clone()),
                ..OfflineModelConfig::default()
            },
            decoding_method: Some(decoding_method.to_string()),
            max_active_paths: MAX_ACTIVE_PATHS,
            hotwords_score: profile.hotword_score,
            ..OfflineRecognizerConfig::default()
        };
        OfflineRecognizer::create(&cfg)
            .map(|recognizer| Self { recognizer })
            .ok_or_else(|| VoiceError::engine_failed("语音识别模型加载失败"))
    }

    // Validated pretokenized payloads only (upstream exits/aborts on malformed hotword input);
    // empty/missing payload falls back to a plain stream.
    fn open_stream(&self, hotwords_payload: Option<&str>) -> OfflineStream {
        match hotwords_payload.filter(|p| !p.is_empty()) {
            Some(payload) => self.recognizer.create_stream_with_hotwords(payload),
            None => self.recognizer.create_stream(),
        }
    }
}

impl NativeDecoder for SherpaOfflineDecoder {
    fn decode_piece(
        &self,
        samples: &[f32],
        hotwords_payload: Option<&str>,
    ) -> Result<String, VoiceError> {
        let stream = self.open_stream(hotwords_payload);
        stream.accept_waveform(DEFAULT_SAMPLE_RATE as i32, samples);
        self.recognizer.decode(&stream);
        Ok(stream
            .get_result()
            .map(|result| result.text.trim().to_string())
            .unwrap_or_default())
    }
}

pub(super) type DecoderFactory = dyn Fn(&VoiceModelConfig, DecodeProfile) -> Result<Box<dyn NativeDecoder>, VoiceError>
    + Send
    + Sync;

struct LoadedDecoder {
    decoder: Box<dyn NativeDecoder>,
    // Optional validated per-stream hotword payload (None => plain streams; never recreated).
    hotwords_payload: Option<String>,
}

/// Generic offline ASR engine (X-ASR zipformer transducer, static sherpa-onnx, CPU provider,
/// 16 kHz). Lifecycle follows the RSS-study rules: ONE lazily loaded persistent recognizer for
/// engine/process lifetime — no idle unload and NO recreate on session/settings/hotword changes
/// (hotwords are per-stream); swapping models requires an app restart (no runtime model switching).
#[derive(Default)]
pub struct OfflineAsrEngine {
    state: Mutex<Option<LoadedDecoder>>,
    profile: DecodeProfile,
    factory: Option<Arc<DecoderFactory>>,
}

impl OfflineAsrEngine {
    pub fn new() -> Self {
        Self::default()
    }

    /// Internal/benchmark hook only (see [`DecodeMode`]); fixed for the engine's lifetime.
    #[doc(hidden)]
    pub fn with_decode_mode(mode: DecodeMode) -> Self {
        Self {
            profile: DecodeProfile {
                mode,
                ..DecodeProfile::default()
            },
            ..Self::default()
        }
    }

    fn lock(&self) -> MutexGuard<'_, Option<LoadedDecoder>> {
        self.state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn make_decoder(
        &self,
        config: &VoiceModelConfig,
    ) -> Result<Box<dyn NativeDecoder>, VoiceError> {
        match &self.factory {
            Some(factory) => factory(config, self.profile),
            None => SherpaOfflineDecoder::create(config, self.profile)
                .map(|decoder| Box::new(decoder) as Box<dyn NativeDecoder>),
        }
    }

    // Single lazy load into the persistent slot; a populated slot is always reused as-is even when
    // callers pass different configs (no recreation/idle unload; restarts swap models).
    fn ensure_loaded<'a>(
        &self,
        slot: &'a mut Option<LoadedDecoder>,
        config: &VoiceModelConfig,
    ) -> Result<&'a LoadedDecoder, VoiceError> {
        if slot.is_none() {
            if config.sample_rate != DEFAULT_SAMPLE_RATE {
                return Err(VoiceError::engine_failed(format!(
                    "Unsupported voice sample rate: {}",
                    config.sample_rate
                )));
            }
            config.check_files()?;
            let decoder = self.make_decoder(config)?;
            *slot = Some(LoadedDecoder {
                decoder,
                hotwords_payload: self.load_hotwords_payload(config),
            });
        }
        slot.as_ref()
            .ok_or_else(|| VoiceError::engine_failed("语音识别器未初始化"))
    }

    // Returns None until per-stream hotword activation (next commit); overridden there to encode
    // built-in dev-tech terms once per persistent load (metadata-only single-line summary).
    fn load_hotwords_payload(&self, _config: &VoiceModelConfig) -> Option<String> {
        None
    }

    #[cfg(test)]
    pub(super) fn with_factory_for_test(
        profile: DecodeProfile,
        factory: Arc<DecoderFactory>,
    ) -> Self {
        Self {
            state: Mutex::new(None),
            profile,
            factory: Some(factory),
        }
    }
}

/// Bounded decode via the engine-entry slice guard: policy (<=30 s) + hard (<=35 s, total samples
/// incl. padding) checks run BEFORE each native call for every caller/path.
fn decode_bounded_piece(
    loaded: &LoadedDecoder,
    samples: &[f32],
    hints: &DecodeHints,
) -> Result<String, VoiceError> {
    let hotwords = loaded.hotwords_payload.as_deref();
    slice_guard::decode_bounded(samples, hints, |piece| {
        check_policy_chunk(piece.len())?;
        check_hard_native_input(piece.len())?;
        loaded.decoder.decode_piece(piece, hotwords)
    })
}

impl VoiceEngine for OfflineAsrEngine {
    fn transcribe(&self, config: &VoiceModelConfig, samples: &[f32]) -> Result<String, VoiceError> {
        self.transcribe_with_hints(config, samples, &DecodeHints::none())
    }

    fn transcribe_with_hints(
        &self,
        config: &VoiceModelConfig,
        samples: &[f32],
        hints: &DecodeHints,
    ) -> Result<String, VoiceError> {
        let mut guard = self.lock();
        let loaded = self.ensure_loaded(&mut guard, config)?;
        decode_bounded_piece(loaded, samples, hints)
    }

    fn prewarm(&self, config: &VoiceModelConfig) {
        let mut guard = self.lock();
        let _ = self.ensure_loaded(&mut guard, config);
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
        self.try_transcribe_with_hints(config, samples, &DecodeHints::none())
    }

    fn try_transcribe_with_hints(
        &self,
        config: &VoiceModelConfig,
        samples: &[f32],
        hints: &DecodeHints,
    ) -> Result<Option<String>, VoiceError> {
        let mut guard = match self.state.try_lock() {
            Ok(guard) => guard,
            Err(TryLockError::WouldBlock) => return Ok(None),
            Err(TryLockError::Poisoned(poisoned)) => poisoned.into_inner(),
        };
        let loaded = self.ensure_loaded(&mut guard, config)?;
        decode_bounded_piece(loaded, samples, hints).map(Some)
    }
}

fn path_string(path: &std::path::Path) -> String {
    path.to_string_lossy().into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::voice::capture::split_at_pauses;
    use crate::voice::types::VoiceErrorCode;
    use std::sync::atomic::{AtomicUsize, Ordering};

    struct CountingDecoder {
        calls: Mutex<Vec<(usize, Option<String>)>>,
    }

    impl NativeDecoder for CountingDecoder {
        fn decode_piece(
            &self,
            samples: &[f32],
            hotwords_payload: Option<&str>,
        ) -> Result<String, VoiceError> {
            self.calls
                .lock()
                .expect("calls")
                .push((samples.len(), hotwords_payload.map(str::to_string)));
            Ok("片段。".into())
        }
    }

    struct TempDir(std::path::PathBuf);

    impl TempDir {
        fn populated(tag: &str) -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let dir = std::env::temp_dir().join(format!(
                "asr-engine-test-{}-{tag}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::SeqCst)
            ));
            std::fs::create_dir_all(&dir).expect("create temp dir");
            for name in [
                "encoder.int8.onnx",
                "decoder.onnx",
                "joiner.int8.onnx",
                "tokens.txt",
            ] {
                std::fs::write(dir.join(name), b"stub").expect("write stub");
            }
            Self(dir)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn counting_engine(
        profile: DecodeProfile,
        fail_attempts: usize,
    ) -> (OfflineAsrEngine, Arc<AtomicUsize>, Arc<CountingDecoder>) {
        let loads = Arc::new(AtomicUsize::new(0));
        let decoder = Arc::new(CountingDecoder {
            calls: Mutex::new(Vec::new()),
        });
        let loads_c = Arc::clone(&loads);
        let decoder_c = Arc::clone(&decoder);
        let factory: Arc<DecoderFactory> = Arc::new(move |config, observed| {
            let attempt = loads_c.fetch_add(1, Ordering::SeqCst);
            assert_eq!(config.sample_rate, DEFAULT_SAMPLE_RATE);
            assert_eq!(observed, profile);
            if attempt < fail_attempts {
                return Err(VoiceError::engine_failed("simulated load failure"));
            }
            Ok(Box::new(SharedCountingDecoder(Arc::clone(&decoder_c))))
        });
        (
            OfflineAsrEngine::with_factory_for_test(profile, factory),
            loads,
            decoder,
        )
    }

    struct SharedCountingDecoder(Arc<CountingDecoder>);

    impl NativeDecoder for SharedCountingDecoder {
        fn decode_piece(
            &self,
            samples: &[f32],
            hotwords_payload: Option<&str>,
        ) -> Result<String, VoiceError> {
            self.0.decode_piece(samples, hotwords_payload)
        }
    }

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
    fn single_lazy_recognizer_persists_across_sessions_settings_toggles_and_reloads() {
        let dir_a = TempDir::populated("a");
        let dir_b = TempDir::populated("b");
        let (engine, loads, decoder) = counting_engine(DecodeProfile::default(), 0);
        assert_eq!(loads.load(Ordering::SeqCst), 0, "lazy until first use");

        let config_a = VoiceModelConfig::in_dir(dir_a.0.clone());
        let mut changed = VoiceModelConfig::in_dir(dir_b.0.clone());
        changed.num_threads = 2;
        // Simulate many sessions and simulated settings toggles (hotword mode is per stream).
        for round in 0..6 {
            let cfg = if round % 2 == 0 { &config_a } else { &changed };
            engine.prewarm(cfg);
            assert!(engine.transcribe(cfg, &[0.2; 400]).is_ok());
            assert!(engine
                .try_transcribe(cfg, &[0.2; 400])
                .expect("ok")
                .is_some());
        }
        assert_eq!(
            loads.load(Ordering::SeqCst),
            1,
            "no recreation/idle-unload/reload across sessions or config changes"
        );
        let rate = DEFAULT_SAMPLE_RATE as usize;
        let mut two_phrases = vec![0.0; 4 * rate];
        two_phrases[..rate].fill(0.02);
        two_phrases[3 * rate..].fill(0.02);
        let joined = engine.transcribe(&changed, &two_phrases).expect("decode");
        assert_eq!(joined, "片段。片段。");
        let calls = decoder.calls.lock().expect("calls");
        assert_eq!(calls.len(), 6 * 2 + 2);
        // Pause [1 s, 3 s) splits at its 2 s midpoint (two 2 s phrases, zero dropped PCM).
        let tail: Vec<usize> = calls[calls.len() - 2..]
            .iter()
            .map(|(len, _)| *len)
            .collect();
        assert_eq!(tail, [2 * rate, 2 * rate]);
        assert!(calls.iter().all(|(_, hw)| hw.is_none()));
    }

    #[test]
    fn try_transcribe_skips_while_busy_without_loading_or_replacing() {
        let dir = TempDir::populated("busy");
        let config = VoiceModelConfig::in_dir(dir.0.clone());
        let (engine, loads, _decoder) = counting_engine(DecodeProfile::default(), 0);
        {
            let _held = engine.lock();
            assert_eq!(
                engine.try_transcribe(&config, &[0.0; 16]).expect("busy"),
                None
            );
            assert_eq!(loads.load(Ordering::SeqCst), 0);
        }
        assert!(engine
            .try_transcribe(&config, &[0.0; 16])
            .expect("ok")
            .is_some());
        assert_eq!(loads.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn failed_load_stays_retryable_then_keeps_single_instance() {
        let dir = TempDir::populated("retry");
        let config = VoiceModelConfig::in_dir(dir.0.clone());
        let (engine, loads, _decoder) = counting_engine(DecodeProfile::default(), 2);
        engine.prewarm(&config);
        assert_eq!(loads.load(Ordering::SeqCst), 1, "failed prewarm counted");
        let err = engine
            .transcribe(&config, &[0.0; 400])
            .expect_err("second failed attempt");
        assert!(err.message.contains("simulated load failure"));
        assert_eq!(loads.load(Ordering::SeqCst), 2);
        for _ in 0..4 {
            assert!(engine.transcribe(&config, &[0.0; 400]).is_ok());
        }
        assert_eq!(
            loads.load(Ordering::SeqCst),
            3,
            "two failed attempts + one persistent load, never recreated"
        );
    }

    #[test]
    fn unsupported_sample_rate_is_rejected_before_creating_recognizer() {
        let dir = TempDir::populated("rate");
        let mut config = VoiceModelConfig::in_dir(dir.0.clone());
        config.sample_rate = 8_000;
        let (engine, loads, _) = counting_engine(DecodeProfile::default(), 0);
        assert!(engine.transcribe(&config, &[0.0; 100]).is_err());
        assert_eq!(loads.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn missing_model_reports_model_missing_before_loading() {
        let dir = TempDir::populated("missing");
        std::fs::remove_file(dir.0.join("joiner.int8.onnx")).expect("remove joiner stub");
        let (engine, loads, _) = counting_engine(DecodeProfile::default(), 0);
        let config = VoiceModelConfig::in_dir(dir.0.clone());
        engine.prewarm(&config);
        let error = engine
            .transcribe(&config, &[0.0; 16])
            .expect_err("missing model");
        assert_eq!(error.code, VoiceErrorCode::ModelMissing);
        assert_eq!(loads.load(Ordering::SeqCst), 0);
    }
}
