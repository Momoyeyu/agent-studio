// Headless, file-injected ASR accuracy harness: PCM goes straight into `SenseVoiceEngine` (and into
// `VoiceManager` through a file-fed `AudioCapture`), so NO audio input or output device is ever
// opened. Acoustic playback testing is forbidden — this harness is the accuracy gate.
//
// Opt-in: skips cleanly (passes) unless both `AGENT_STUDIO_VOICE_MODEL_DIR` and
// `AGENT_STUDIO_VOICE_FIXTURE_DIR` point at populated directories, keeping `--locked` CI fast.
//
// Fixture provenance (downloaded into git-ignored `.voice-fixtures/`, never committed):
//   Repo:     https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17
//   Revision: 2365baeacb507f821a0c8120fcee3d484dba7a07 (pinned; same source as the bundled weights)
//   zh.wav:   .../resolve/<revision>/test_wavs/zh.wav  (16 kHz mono PCM16, 178988 bytes)
//             SHA-256 b77f1794fe374a0ba1ee1dc458bfaf9349496cbbfc32780c50ba3c5a7ad8e373
//   en.wav:   .../resolve/<revision>/test_wavs/en.wav  (16 kHz mono PCM16, 228908 bytes)
//             SHA-256 eb1eb008904465b74c304aad8342e8c7d3c6e61ffe9f66adcaca9cf0f76a93f4
//   License:  Upstream sherpa-onnx reference test clips shipped alongside the SenseVoiceSmall
//             export; weights are under the FunASR Model Open Source License Agreement v1.1 (see
//             `.voice-model/sensevoice/MODEL_LICENSE.md`). Local-only, never redistributed here.
//   Mixed zh+en: upstream `test_wavs/` has only monolingual clips (en/ja/ko/yue/zh), so the mixed
//             case concatenates `zh.wav` + 300 ms silence + `en.wav` in memory — concatenated
//             bilingual audio, NOT naturally code-switched speech.

mod wav;

use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use agent_studio_lib::voice::capture::{normalize_rms, MIN_SPEECH_LEVEL};
use agent_studio_lib::voice::types::{VoiceModelConfig, DEFAULT_SAMPLE_RATE, MODEL_DIR_ENV};
use agent_studio_lib::voice::{
    AudioCapture, CaptureBuffer, CaptureStream, SenseVoiceEngine, VoiceEngine, VoiceError,
    VoiceManager,
};
use wav::load_fixture_16k;

const FIXTURE_DIR_ENV: &str = "AGENT_STUDIO_VOICE_FIXTURE_DIR";

// Reference transcripts for the pinned fixtures above (exact SenseVoiceSmall-int8 output, verified
// deterministic across repeated runs at num_threads=4), pinned so any accuracy regression or model
// swap fails loudly. Two known upstream quirks are pinned rather than papered over:
//   - `en.wav`: the model decodes the final word as "code" (the upstream clip script reads "gold").
//   - `mixed(zh+300ms+en)`: decoding both languages in one 13 s window drifts slightly from the
//     monolingual passes ("早9点" vs "早上9点", "5 pieces of good" vs "50 pieces of code"), while
//     still recognizing both languages in a single pass.
const ZH_EXPECTED: &str = "开饭时间早上9点至下午5点。";
const EN_EXPECTED: &str =
    "The tribal chieftain called for the boy and presented him with 50 pieces of code.";
const MIXED_EXPECTED: &str = "开饭时间早9点至下午5点 the tribal chieftain called for the boy and presented him with 5 pieces of good.";

// Tolerant comparison: fold full-width ASCII forms, drop whitespace + punctuation, lowercase.
fn normalize_for_compare(text: &str) -> String {
    text.chars()
        .map(|ch| match ch {
            '\u{FF01}'..='\u{FF5E}' => char::from_u32(ch as u32 - 0xFEE0).unwrap_or(ch),
            other => other,
        })
        .filter(|ch| ch.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

fn is_gated_as_silence(samples: &[f32]) -> bool {
    samples.len() < 4_000 || normalize_rms(samples) < MIN_SPEECH_LEVEL
}

fn amplitude_for_dbfs(dbfs: f32) -> f32 {
    10.0_f32.powf(dbfs / 20.0)
}

// Deterministic uniform noise scaled so its RMS sits at `dbfs` (uniform [-A, A] has RMS A/sqrt(3)).
fn noise_floor(samples: usize, dbfs: f32) -> Vec<f32> {
    let amplitude = amplitude_for_dbfs(dbfs) * 3.0_f32.sqrt();
    let mut seed = 0x2545_F491_u32;
    (0..samples)
        .map(|_| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            let unit = (seed >> 8) as f32 / f32::from(u16::MAX) / 256.0;
            (unit * 2.0 - 1.0) * amplitude
        })
        .collect()
}

struct StubModelDir(PathBuf);

impl StubModelDir {
    fn new() -> Self {
        static COUNTER: AtomicUsize = AtomicUsize::new(0);
        let unique = COUNTER.fetch_add(1, Ordering::SeqCst);
        let root = std::env::temp_dir().join(format!(
            "agent-studio-asr-harness-{}-{unique}",
            std::process::id()
        ));
        let model_dir = root.join("runtime").join("voice").join("sensevoice");
        std::fs::create_dir_all(&model_dir).expect("create stub model dir");
        std::fs::write(model_dir.join("model.int8.onnx"), b"stub").expect("write model");
        std::fs::write(model_dir.join("tokens.txt"), b"stub").expect("write tokens");
        Self(root)
    }
}

impl Drop for StubModelDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

// File/buffer-fed capture: pushes prepared PCM into `CaptureBuffer` and opens zero audio devices.
struct BufferCapture {
    samples: Vec<f32>,
}

struct NullStream;

impl CaptureStream for NullStream {}

impl AudioCapture for BufferCapture {
    fn start(
        &self,
        buffer: Arc<Mutex<CaptureBuffer>>,
    ) -> Result<Box<dyn CaptureStream>, VoiceError> {
        buffer
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push_samples(&self.samples);
        Ok(Box::new(NullStream))
    }
}

#[derive(Default)]
struct CountingEngine {
    calls: AtomicUsize,
}

impl VoiceEngine for CountingEngine {
    fn transcribe(
        &self,
        _config: &VoiceModelConfig,
        _samples: &[f32],
    ) -> Result<String, VoiceError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Ok("decoded".to_string())
    }
}

fn stop_through_manager(samples: Vec<f32>) -> (String, u64, usize) {
    let stub = StubModelDir::new();
    let engine = Arc::new(CountingEngine::default());
    let manager = Arc::new(VoiceManager::new(
        Arc::new(BufferCapture { samples }),
        Arc::clone(&engine) as Arc<dyn VoiceEngine>,
    ));
    manager.set_resource_dir(Some(stub.0.clone()));
    let started = manager.start().expect("start");
    let transcript = manager.stop(&started.session_id).expect("stop");
    (
        transcript.text,
        transcript.elapsed_ms,
        engine.calls.load(Ordering::SeqCst),
    )
}

#[test]
fn silence_gate_blocks_quiet_buffers_before_reaching_the_engine() {
    let digital_silence = vec![0.0_f32; 51_200]; // 3.2 s, the QA hallucination repro length
    assert!(is_gated_as_silence(&digital_silence));
    let (text, elapsed_ms, calls) = stop_through_manager(digital_silence);
    assert_eq!(text, "");
    assert_eq!(elapsed_ms, 0);
    assert_eq!(calls, 0, "digital silence must never invoke the engine");

    let room_noise = noise_floor(51_200, -55.0);
    assert!(is_gated_as_silence(&room_noise));
    let (text, elapsed_ms, calls) = stop_through_manager(room_noise);
    assert_eq!(text, "");
    assert_eq!(elapsed_ms, 0);
    assert_eq!(calls, 0, "-55 dBFS room noise must never invoke the engine");

    // Speech-level signal (-28 dBFS RMS sine) clears the gate and reaches the engine.
    let amplitude = amplitude_for_dbfs(-25.0);
    let step = 2.0 * std::f32::consts::PI * 440.0 / DEFAULT_SAMPLE_RATE as f32;
    let speech: Vec<f32> = (0..16_000)
        .map(|i| amplitude * (step * i as f32).sin())
        .collect();
    assert!(!is_gated_as_silence(&speech));
    let (text, _elapsed_ms, calls) = stop_through_manager(speech);
    assert_eq!(text, "decoded");
    assert_eq!(calls, 1);
}

fn env_dir(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

fn resolve_harness_env() -> Option<(VoiceModelConfig, PathBuf)> {
    if env_dir(MODEL_DIR_ENV).is_none() {
        println!("SKIP voice_asr_accuracy: {MODEL_DIR_ENV} is not set");
        return None;
    }
    let config = VoiceModelConfig::resolve(None);
    if let Err(error) = config.check_files() {
        println!("SKIP voice_asr_accuracy: {error}");
        return None;
    }
    let fixture_dir = env_dir(FIXTURE_DIR_ENV).filter(|dir| dir.is_dir());
    if fixture_dir.is_none() {
        println!("SKIP voice_asr_accuracy: {FIXTURE_DIR_ENV} is unset or not a directory");
        return None;
    }
    fixture_dir.map(|dir| (config, dir))
}

#[test]
fn sensevoice_transcribes_reference_clips_accurately() {
    let Some((config, fixture_dir)) = resolve_harness_env() else {
        return;
    };
    let zh = load_fixture_16k(&fixture_dir, "zh.wav");
    let en = load_fixture_16k(&fixture_dir, "en.wav");
    let mut mixed = Vec::with_capacity(zh.len() + en.len() + 4_800);
    mixed.extend_from_slice(&zh);
    mixed.extend_from_slice(&[0.0_f32; 4_800]); // 300 ms pause at 16 kHz
    mixed.extend_from_slice(&en);

    // One engine instance so the ~300 ms cold model load is paid once, on the first clip.
    let engine = SenseVoiceEngine::default();
    for (name, samples, expected) in [
        ("zh.wav", &zh, ZH_EXPECTED),
        ("en.wav", &en, EN_EXPECTED),
        ("mixed(zh+300ms+en)", &mixed, MIXED_EXPECTED),
    ] {
        let level = normalize_rms(samples);
        assert!(
            !is_gated_as_silence(samples),
            "{name} was rejected by the silence gate (level {level:.3})"
        );
        let started = Instant::now();
        let actual = engine
            .transcribe(&config, samples)
            .unwrap_or_else(|e| panic!("{name} decode failed: {e}"));
        let decode_ms = started.elapsed().as_millis();
        println!(
            "[{name}] samples={} duration_ms={} level={level:.3} decode_ms={decode_ms}\n  expected: {expected}\n  actual:   {actual}",
            samples.len(),
            samples.len() * 1_000 / DEFAULT_SAMPLE_RATE as usize,
        );
        assert_eq!(
            normalize_for_compare(&actual),
            normalize_for_compare(expected),
            "{name} transcript mismatch"
        );
    }
}
