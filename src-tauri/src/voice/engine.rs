mod input;

use std::sync::{Arc, Mutex, MutexGuard, TryLockError};

use sherpa_onnx::{
    OfflineModelConfig, OfflineRecognizer, OfflineRecognizerConfig, OfflineStream,
    OfflineTransducerModelConfig,
};

use super::hotwords::{HotwordVocab, HOTWORD_BOOST, MAX_ACTIVE_PATHS};
pub use super::slice_guard::DecodeHints;
use super::slice_guard::{self, check_hard_native_input, check_policy_chunk};
use super::types::{VoiceError, VoiceModelConfig, DEFAULT_SAMPLE_RATE};
use super::vad::{SileroVadDetector, SpeechDetector};

/// Internal/benchmark-only decode search mode (not exposed through settings/UI/IPC).
#[doc(hidden)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DecodeMode {
    ModifiedBeamSearch,
    Greedy,
}

/// Fixed-per-instance decode profile (shipped default: Q3a per-stream built-in dev-tech hotwords
/// at boost 1.5 with MBS@4; unassisted profiles exist only for internal tests/benchmarks).
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) struct DecodeProfile {
    pub(super) mode: DecodeMode,
    pub(super) hotwords: bool,
    /// Boost configured on the recognizer; applies only when per-stream hotwords are supplied.
    pub(super) hotword_score: f32,
}

impl Default for DecodeProfile {
    fn default() -> Self {
        Self {
            mode: DecodeMode::ModifiedBeamSearch,
            hotwords: true,
            hotword_score: HOTWORD_BOOST,
        }
    }
}

impl DecodeProfile {
    pub(super) fn unassisted(mode: DecodeMode) -> Self {
        Self {
            mode,
            hotwords: false,
            hotword_score: 0.0,
        }
    }

    /// sherpa-onnx offline hotwords require modified beam search; greedy stays plain (unassisted).
    pub(super) fn effective_hotwords(&self) -> bool {
        self.hotwords && self.mode == DecodeMode::ModifiedBeamSearch
    }

    pub(super) fn effective_score(&self) -> f32 {
        if self.effective_hotwords() {
            self.hotword_score
        } else {
            0.0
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
                model_type: Some("transducer".to_string()),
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
            hotwords_score: profile.effective_score(),
            ..OfflineRecognizerConfig::default()
        };
        OfflineRecognizer::create(&cfg)
            .map(|recognizer| Self { recognizer })
            .ok_or_else(|| VoiceError::engine_failed("语音识别模型加载失败"))
    }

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
        let Some(audio) = input::decoder_input(samples) else {
            return Ok(String::new());
        };
        let stream = self.open_stream(hotwords_payload);
        stream.accept_waveform(DEFAULT_SAMPLE_RATE as i32, &audio);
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

    /// Internal/benchmark hook only (unassisted profile; see [`DecodeMode`]), fixed for the
    /// engine's lifetime. Default engines ship Q3a per-stream hotwords (MBS@4, boost 1.5).
    #[doc(hidden)]
    pub fn with_decode_mode(mode: DecodeMode) -> Self {
        Self {
            profile: DecodeProfile::unassisted(mode),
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

    // Encodes built-in dev-tech hotwords ONCE per persistent load (passed per stream; the
    // recognizer is never recreated for hotword/config toggles). Metadata-only one-line summary
    // (counts/parameters only — never transcripts, audio, or term dumps); empty/dropped -> plain.
    fn load_hotwords_payload(&self, config: &VoiceModelConfig) -> Option<String> {
        if !self.profile.effective_hotwords() {
            return None;
        }
        let encoded = HotwordVocab::builtin_from_dir(&config.tokens_path());
        eprintln!(
            "[voice] hotwords requested={} kept={} dropped={} pieces={} boost={:.1} max_paths={MAX_ACTIVE_PATHS}",
            encoded.requested,
            encoded.entries.len(),
            encoded.dropped.len(),
            encoded.piece_count(),
            self.profile.hotword_score,
        );
        encoded.payload().map(str::to_string)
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
    use crate::voice::types::{VoiceErrorCode, MODEL_DIR_ENV};
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn default_profile_is_q3a_hotwords_and_unassisted_hooks_disable_them() {
        let shipped = DecodeProfile::default();
        assert_eq!(shipped.mode, DecodeMode::ModifiedBeamSearch);
        assert!(shipped.effective_hotwords());
        assert_eq!(shipped.hotword_score, 1.5);
        assert_eq!(shipped.effective_score(), 1.5);
        assert_eq!(MAX_ACTIVE_PATHS, 4);
        for mode in [DecodeMode::ModifiedBeamSearch, DecodeMode::Greedy] {
            let plain = DecodeProfile::unassisted(mode);
            assert_eq!(plain.mode, mode);
            assert!(!plain.effective_hotwords());
            assert_eq!(plain.effective_score(), 0.0);
        }
        // Hotwords are MBS-only: even a hotwords-flagged greedy profile stays plain (never fed).
        let greedy_with_hotwords = DecodeProfile {
            mode: DecodeMode::Greedy,
            hotwords: true,
            hotword_score: HOTWORD_BOOST,
        };
        assert!(!greedy_with_hotwords.effective_hotwords());
        assert_eq!(greedy_with_hotwords.effective_score(), 0.0);
        let missing = HotwordVocab::builtin_from_dir(std::path::Path::new("no/such/tokens.txt"));
        assert_eq!(missing.requested, 49);
        assert_eq!(missing.dropped.len(), 49);
        assert!(missing.payload().is_none());
    }

    #[derive(Default)]
    struct PayloadSpy {
        creations: AtomicUsize,
        pieces: Mutex<Vec<(usize, Option<String>)>>,
    }

    fn payload_engine(profile: DecodeProfile, spy: &Arc<PayloadSpy>) -> OfflineAsrEngine {
        let spy_c = Arc::clone(spy);
        let factory: Arc<DecoderFactory> = Arc::new(move |_config, _profile| {
            spy_c.creations.fetch_add(1, Ordering::SeqCst);
            let spy = Arc::clone(&spy_c);
            Ok(Box::new(SpyPieceDecoder(spy)) as Box<dyn NativeDecoder>)
        });
        OfflineAsrEngine::with_factory_for_test(profile, factory)
    }

    struct SpyPieceDecoder(Arc<PayloadSpy>);

    impl NativeDecoder for SpyPieceDecoder {
        fn decode_piece(
            &self,
            samples: &[f32],
            hotwords_payload: Option<&str>,
        ) -> Result<String, VoiceError> {
            self.0
                .pieces
                .lock()
                .expect("spy pieces")
                .push((samples.len(), hotwords_payload.map(str::to_string)));
            Ok("ok。".into())
        }
    }

    struct OwnedModelDir(std::path::PathBuf);

    impl Drop for OwnedModelDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn write_transducer_dir(tokens_source: Option<&std::path::Path>) -> OwnedModelDir {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!(
            "asr-hotwords-test-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::SeqCst)
        ));
        std::fs::create_dir_all(&dir).expect("create dir");
        for file in ["encoder.int8.onnx", "decoder.onnx", "joiner.int8.onnx"] {
            std::fs::write(dir.join(file), b"stub").expect("stub");
        }
        match tokens_source {
            Some(path) => {
                std::fs::copy(path, dir.join("tokens.txt")).expect("copy tokens");
            }
            None => {
                std::fs::write(dir.join("tokens.txt"), "stub\n").expect("stub tokens");
            }
        }
        OwnedModelDir(dir)
    }

    #[test]
    fn hotwords_fall_back_to_plain_streams_when_vocab_is_empty_and_never_recreate() {
        let dir = write_transducer_dir(None);
        let cfg = VoiceModelConfig::in_dir(dir.0.clone());
        let spy = Arc::new(PayloadSpy::default());
        let engine = payload_engine(DecodeProfile::default(), &spy);
        for _ in 0..3 {
            engine.transcribe(&cfg, &[0.0; 3_200]).expect("decode");
            // Simulated settings/config toggles reuse the single persistent recognizer.
            let other = VoiceModelConfig::in_dir(dir.0.clone());
            engine.transcribe(&other, &[0.0; 3_200]).expect("decode");
        }
        assert_eq!(spy.creations.load(Ordering::SeqCst), 1);
        let pieces = spy.pieces.lock().expect("spy pieces");
        assert_eq!(pieces.len(), 6);
        assert!(pieces.iter().all(|(_, hw)| hw.is_none()));
    }

    // File-only (tokens.txt read; factory spy — zero sherpa recognizer creation/model load).
    #[test]
    fn builtin_hotwords_are_encoded_once_and_forwarded_per_piece_when_enabled() {
        let Some(dir_env) = std::env::var_os(MODEL_DIR_ENV).filter(|v| !v.is_empty()) else {
            println!("SKIP engine hotwords forwarding: {MODEL_DIR_ENV} unset");
            return;
        };
        let tokens = std::path::PathBuf::from(dir_env).join("tokens.txt");
        if !tokens.is_file() {
            println!("SKIP engine hotwords forwarding: tokens.txt unavailable");
            return;
        }
        let dir = write_transducer_dir(Some(&tokens));
        let cfg = VoiceModelConfig::in_dir(dir.0.clone());
        let loud = vec![0.2_f32; 45 * DEFAULT_SAMPLE_RATE as usize];
        let enabled = Arc::new(PayloadSpy::default());
        let engine = payload_engine(DecodeProfile::default(), &enabled);
        engine.transcribe(&cfg, &loud).expect("enabled decode");
        engine.transcribe(&cfg, &[0.0; 3_200]).expect("session 2");
        assert_eq!(enabled.creations.load(Ordering::SeqCst), 1);
        {
            let pieces = enabled.pieces.lock().expect("spy pieces");
            assert!(pieces.len() >= 3);
            let mut total = 0;
            for (len, hw) in pieces.iter() {
                assert!(*len <= slice_guard::MAX_DECODE_CHUNK_SAMPLES);
                let hw = hw.as_deref().expect("hotword payload forwarded per stream");
                assert_eq!(hw.len(), 543);
                assert_eq!(hw.matches('/').count(), 48);
                total += len;
            }
            assert!(total >= loud.len());
        }
        // Unassisted & hotwords-flagged greedy profiles stay plain with real tokens too.
        for profile in [
            DecodeProfile::unassisted(DecodeMode::ModifiedBeamSearch),
            DecodeProfile::unassisted(DecodeMode::Greedy),
            DecodeProfile {
                mode: DecodeMode::Greedy,
                hotwords: true,
                hotword_score: HOTWORD_BOOST,
            },
        ] {
            let spy = Arc::new(PayloadSpy::default());
            let engine = payload_engine(profile, &spy);
            engine
                .transcribe(&cfg, &[0.0; 3_200])
                .expect("plain decode");
            assert_eq!(spy.creations.load(Ordering::SeqCst), 1);
            assert!(spy
                .pieces
                .lock()
                .expect("spy pieces")
                .iter()
                .all(|(_, hw)| hw.is_none()));
        }
    }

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
