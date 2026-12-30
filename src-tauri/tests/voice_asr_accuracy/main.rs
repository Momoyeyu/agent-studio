// Headless, file-injected ASR accuracy harness: PCM goes straight into `SenseVoiceEngine` (and into
// `VoiceManager` through a file-fed `AudioCapture`), so NO audio input or output device is ever
// opened. Acoustic playback testing is forbidden — this harness is the accuracy gate.
//
// Opt-in: model-backed tests skip cleanly (pass) unless both `AGENT_STUDIO_VOICE_MODEL_DIR` and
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

mod live_loop;
#[cfg(test)]
mod live_loop_tests;
mod metrics;
#[cfg(test)]
mod metrics_tests;
#[cfg(test)]
mod opt_in_baseline;
mod pace_capture;
mod polish;
mod polish_score;
#[cfg(test)]
mod polish_tests;
#[cfg(test)]
mod segment_commit;
mod streaming;
mod stress;
mod stress_gate;
#[cfg(test)]
mod stress_tests;
mod synth;
mod wav;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use agent_studio_lib::voice::capture::{measure_speech_activity, SpeechActivity};
use agent_studio_lib::voice::types::{VoiceModelConfig, DEFAULT_SAMPLE_RATE, MODEL_DIR_ENV};
use agent_studio_lib::voice::{
    AudioCapture, CaptureBuffer, CaptureStream, SenseVoiceEngine, VoiceEngine, VoiceError,
    VoiceManager,
};
use synth::{attenuate, pink_noise, room_noise_cases, swelling_pink_noise};
use wav::load_fixture_16k;

const FIXTURE_DIR_ENV: &str = "AGENT_STUDIO_VOICE_FIXTURE_DIR";

// Reference transcripts for the pinned fixtures above (exact SenseVoiceSmall-int8 output, verified
// deterministic across repeated runs at num_threads=4), pinned so any accuracy regression or model
// swap fails loudly. Two known upstream quirks are pinned rather than papered over:
//   - `en.wav`: the model decodes the final word as "code" (the upstream clip script reads "gold").
//   - `mixed(zh+300ms+en)`: decoding both languages in one 13 s window drifts slightly from the
//     monolingual passes ("早9点" vs "早上9点", "5 pieces of good" vs "50 pieces of code"), while
//     still recognizing both languages in a single pass.
// Clean attenuation by -20 / -25 dB leaves the monolingual transcripts unchanged.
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

fn print_stats(name: &str, samples: &[f32], stats: &SpeechActivity) {
    println!(
        "[{name}] samples={} duration_ms={} rms_dbfs={:.1} frame_p50_dbfs={:.1} frame_p95_dbfs={:.1} dynamic_db={:.1} speech={}",
        samples.len(),
        samples.len() * 1_000 / DEFAULT_SAMPLE_RATE as usize,
        stats.rms_dbfs,
        stats.frame_p50_dbfs,
        stats.frame_p95_dbfs,
        stats.dynamic_db(),
        stats.is_speech,
    );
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
        std::fs::write(model_dir.join("silero_vad.onnx"), b"stub").expect("write vad");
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

struct StubEngine {
    text: String,
    calls: AtomicUsize,
}

impl StubEngine {
    fn returning(text: &str) -> Arc<Self> {
        Arc::new(Self {
            text: text.to_string(),
            calls: AtomicUsize::new(0),
        })
    }
}

impl VoiceEngine for StubEngine {
    fn transcribe(
        &self,
        _config: &VoiceModelConfig,
        _samples: &[f32],
    ) -> Result<String, VoiceError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Ok(self.text.clone())
    }
}

fn stop_through_manager(samples: Vec<f32>, engine: Arc<dyn VoiceEngine>) -> (String, u64) {
    let stub = StubModelDir::new();
    let manager = Arc::new(VoiceManager::new(
        Arc::new(BufferCapture { samples }),
        engine,
    ));
    manager.set_resource_dir(Some(stub.0.clone()));
    let started = manager.start().expect("start");
    let transcript = manager.stop(&started.session_id).expect("stop");
    (transcript.text, transcript.elapsed_ms)
}

// 3 s of 100 ms frames in a 2 quiet (-50 dBFS) : 1 loud (-20 dBFS) pattern: speech-like dynamics.
fn speech_like_buffer() -> Vec<f32> {
    const FRAME: usize = 1_600;
    (0..30)
        .flat_map(|i| {
            let amplitude = if i % 3 == 2 { 0.1_f32 } else { 0.003_162_3 };
            std::iter::repeat_n(amplitude, FRAME)
        })
        .collect()
}

#[test]
fn speech_gate_blocks_room_noise_before_reaching_the_engine() {
    for (name, samples) in room_noise_cases() {
        let stats = measure_speech_activity(&samples);
        print_stats(&name, &samples, &stats);
        assert!(!stats.is_speech, "{name} must be gated as non-speech");
        let engine = StubEngine::returning("decoded");
        let (text, elapsed_ms) =
            stop_through_manager(samples, Arc::clone(&engine) as Arc<dyn VoiceEngine>);
        assert_eq!(text, "", "{name}");
        assert_eq!(elapsed_ms, 0, "{name}");
        assert_eq!(engine.calls.load(Ordering::SeqCst), 0, "{name}");
    }

    let speech = speech_like_buffer();
    let stats = measure_speech_activity(&speech);
    print_stats("speech-like bursts", &speech, &stats);
    assert!(stats.is_speech);
    let engine = StubEngine::returning("decoded");
    let (text, _elapsed_ms) =
        stop_through_manager(speech, Arc::clone(&engine) as Arc<dyn VoiceEngine>);
    assert_eq!(text, "decoded");
    assert_eq!(engine.calls.load(Ordering::SeqCst), 1);
}

#[test]
fn punctuation_only_engine_output_is_dropped() {
    for raw in [".", "。", " ,?! "] {
        let (text, _elapsed_ms) =
            stop_through_manager(speech_like_buffer(), StubEngine::returning(raw));
        assert_eq!(text, "", "punctuation-only {raw:?} must be dropped");
    }
    let (text, _elapsed_ms) =
        stop_through_manager(speech_like_buffer(), StubEngine::returning("好的。"));
    assert_eq!(text, "好的。");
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

fn load_reference_clips(fixture_dir: &Path) -> Vec<(String, Vec<f32>, &'static str)> {
    let zh = load_fixture_16k(fixture_dir, "zh.wav");
    let en = load_fixture_16k(fixture_dir, "en.wav");
    let mut mixed = Vec::with_capacity(zh.len() + en.len() + 4_800);
    mixed.extend_from_slice(&zh);
    mixed.extend_from_slice(&[0.0_f32; 4_800]); // 300 ms pause at 16 kHz
    mixed.extend_from_slice(&en);

    let mut clips = vec![
        ("zh.wav".to_string(), zh.clone(), ZH_EXPECTED),
        ("en.wav".to_string(), en.clone(), EN_EXPECTED),
        ("mixed(zh+300ms+en)".to_string(), mixed, MIXED_EXPECTED),
    ];
    for db in [20.0_f32, 25.0] {
        clips.push((
            format!("zh.wav -{db:.0}dB"),
            attenuate(&zh, db),
            ZH_EXPECTED,
        ));
        clips.push((
            format!("en.wav -{db:.0}dB"),
            attenuate(&en, db),
            EN_EXPECTED,
        ));
    }
    clips
}

#[test]
fn sensevoice_transcribes_reference_and_attenuated_clips_accurately() {
    let Some((config, fixture_dir)) = resolve_harness_env() else {
        return;
    };
    // One engine instance so the ~300 ms cold model load is paid once, on the first clip.
    let engine = SenseVoiceEngine::default();
    for (name, samples, expected) in load_reference_clips(&fixture_dir) {
        let stats = measure_speech_activity(&samples);
        print_stats(&name, &samples, &stats);
        assert!(stats.is_speech, "{name} was rejected by the speech gate");
        let started = Instant::now();
        let actual = engine
            .transcribe(&config, &samples)
            .unwrap_or_else(|e| panic!("{name} decode failed: {e}"));
        let decode_ms = started.elapsed().as_millis();
        println!("  decode_ms={decode_ms}\n  expected: {expected}\n  actual:   {actual}");
        assert_eq!(
            normalize_for_compare(&actual),
            normalize_for_compare(expected),
            "{name} transcript mismatch"
        );
    }

    // Quiet speaker (-25 dB) padded with 2 s of -45 dBFS room tone on both sides: must clear the
    // gate and still produce a non-empty transcript (exact wording drifts slightly under noise).
    let zh_quiet = attenuate(&load_fixture_16k(&fixture_dir, "zh.wav"), 25.0);
    let mut padded = pink_noise(32_000, -45.0);
    padded.extend_from_slice(&zh_quiet);
    padded.extend_from_slice(&pink_noise(32_000, -45.0));
    let stats = measure_speech_activity(&padded);
    print_stats("zh.wav -25dB padded 2s pink -45dBFS", &padded, &stats);
    assert!(
        stats.is_speech,
        "quiet speech in room tone must pass the gate"
    );
    let actual = engine.transcribe(&config, &padded).expect("padded decode");
    println!("  actual:   {actual}");
    assert!(!normalize_for_compare(&actual).is_empty());
}

#[test]
fn sensevoice_returns_empty_for_room_noise_through_voice_manager() {
    if resolve_harness_env().is_none() {
        return;
    }
    // `VoiceManager::new` resolves `AGENT_STUDIO_VOICE_MODEL_DIR`; one shared engine loads once.
    let engine = Arc::new(SenseVoiceEngine::default());
    let stop_real = |samples: Vec<f32>| -> String {
        let manager = Arc::new(VoiceManager::new(
            Arc::new(BufferCapture { samples }),
            Arc::clone(&engine) as Arc<dyn VoiceEngine>,
        ));
        let started = manager.start().expect("start");
        manager.stop(&started.session_id).expect("stop").text
    };

    for (name, samples) in room_noise_cases() {
        let text = stop_real(samples);
        println!("[{name}] transcript={text:?}");
        assert_eq!(text, "", "{name} must leave the composer empty");
    }

    // A 14 s +/-4 dB pink swell clears the speech gate (dynamic_db ~4.1 dB) and SenseVoice decodes
    // it to "." — the punctuation-only filter must still leave the composer empty.
    let swell = swelling_pink_noise(14 * DEFAULT_SAMPLE_RATE as usize, -35.0, 4.0);
    let stats = measure_speech_activity(&swell);
    print_stats("swell -35dBFS +/-4dB 14s", &swell, &stats);
    assert!(
        stats.is_speech,
        "swell must reach the engine for this to test the punctuation filter"
    );
    let text = stop_real(swell);
    println!("[swell -35dBFS +/-4dB 14s] transcript={text:?}");
    assert_eq!(text, "", "punctuation-only decode must be dropped");
}
