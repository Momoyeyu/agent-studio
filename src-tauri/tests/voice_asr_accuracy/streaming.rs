// Live partial transcription against the real bundled SenseVoiceSmall-int8 model. Feeds fixtures
// and synthetic room noise into `VoiceManager` in 100 ms chunks; opens zero audio devices.

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use agent_studio_lib::voice::capture::{
    measure_speech_activity, MAX_RECORDING_SAMPLES, MAX_RECORDING_SECONDS,
};
use agent_studio_lib::voice::types::DEFAULT_SAMPLE_RATE;
use agent_studio_lib::voice::{
    AudioCapture, CaptureBuffer, CaptureStream, SenseVoiceEngine, VoiceEngine, VoiceError,
    VoiceManager, VoiceModelConfig, VoiceStateEvent, VoiceStatus,
};

use super::live_loop::RecordingEngine;
use super::synth::{pink_noise, room_noise_cases};
use super::wav::load_fixture_16k;
use super::{normalize_for_compare, resolve_harness_env, EN_EXPECTED, ZH_EXPECTED};

const CHUNK_SAMPLES: usize = DEFAULT_SAMPLE_RATE as usize / 10; // 100 ms

// Pushes `samples` into `CaptureBuffer` in 100 ms chunks from a feeder thread, pausing `pace`
// between chunks (100 ms = real time) and stopping when the stream handle is dropped.
pub(super) struct ChunkedCapture {
    pub(super) samples: Vec<f32>,
    pub(super) pace: Duration,
    pub(super) pushed: Arc<AtomicUsize>,
}

// Records `(input_samples, decode_ms)` for every engine call so segment-commit tests can prove
// that post-commit partials and Stop decode only the uncommitted tail.
#[derive(Default, Clone)]
pub(super) struct DecodeProbe {
    pub(super) partials: Vec<(usize, u64)>,
    pub(super) finals: Vec<(usize, u64)>,
}

pub(super) struct ProbedEngine {
    inner: Arc<SenseVoiceEngine>,
    probe: Arc<Mutex<DecodeProbe>>,
    suppress_detector: bool,
}

impl ProbedEngine {
    pub(super) fn new(inner: Arc<SenseVoiceEngine>) -> (Arc<Self>, Arc<Mutex<DecodeProbe>>) {
        Self::build(inner, false)
    }

    // Simulates a missing/corrupt `silero_vad.onnx` so `VoiceManager` takes the energy fallback.
    pub(super) fn without_detector(
        inner: Arc<SenseVoiceEngine>,
    ) -> (Arc<Self>, Arc<Mutex<DecodeProbe>>) {
        Self::build(inner, true)
    }

    fn build(
        inner: Arc<SenseVoiceEngine>,
        suppress_detector: bool,
    ) -> (Arc<Self>, Arc<Mutex<DecodeProbe>>) {
        let probe = Arc::new(Mutex::new(DecodeProbe::default()));
        (
            Arc::new(Self {
                inner,
                probe: Arc::clone(&probe),
                suppress_detector,
            }),
            probe,
        )
    }
}

impl VoiceEngine for ProbedEngine {
    fn transcribe(&self, config: &VoiceModelConfig, samples: &[f32]) -> Result<String, VoiceError> {
        let started = Instant::now();
        let result = self.inner.transcribe(config, samples);
        self.probe
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .finals
            .push((samples.len(), started.elapsed().as_millis() as u64));
        result
    }

    fn prewarm(&self, config: &VoiceModelConfig) {
        self.inner.prewarm(config);
    }

    fn create_speech_detector(
        &self,
        config: &VoiceModelConfig,
    ) -> Option<Box<dyn agent_studio_lib::voice::SpeechDetector>> {
        if self.suppress_detector {
            return None;
        }
        self.inner.create_speech_detector(config)
    }

    fn try_transcribe(
        &self,
        config: &VoiceModelConfig,
        samples: &[f32],
    ) -> Result<Option<String>, VoiceError> {
        let started = Instant::now();
        let result = self.inner.try_transcribe(config, samples);
        if matches!(result, Ok(Some(_))) {
            self.probe
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .partials
                .push((samples.len(), started.elapsed().as_millis() as u64));
        }
        result
    }
}

struct FeederStream {
    stop: Arc<AtomicBool>,
    feeder: Option<JoinHandle<()>>,
}

impl CaptureStream for FeederStream {}

impl Drop for FeederStream {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(feeder) = self.feeder.take() {
            let _ = feeder.join();
        }
    }
}

impl AudioCapture for ChunkedCapture {
    fn start(
        &self,
        buffer: Arc<Mutex<CaptureBuffer>>,
    ) -> Result<Box<dyn CaptureStream>, VoiceError> {
        let stop = Arc::new(AtomicBool::new(false));
        let feeder_stop = Arc::clone(&stop);
        let pushed = Arc::clone(&self.pushed);
        let samples = self.samples.clone();
        let pace = self.pace;
        let feeder = std::thread::spawn(move || {
            for chunk in samples.chunks(CHUNK_SAMPLES) {
                if feeder_stop.load(Ordering::SeqCst) {
                    return;
                }
                buffer
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner())
                    .push_samples(chunk);
                pushed.fetch_add(chunk.len(), Ordering::SeqCst);
                if !pace.is_zero() {
                    std::thread::sleep(pace);
                }
            }
        });
        Ok(Box::new(FeederStream {
            stop,
            feeder: Some(feeder),
        }))
    }
}

struct LiveRun {
    partials: Vec<(u64, String)>,
    final_text: String,
}

fn run_live(engine: Arc<SenseVoiceEngine>, samples: Vec<f32>, pace: Duration) -> LiveRun {
    let total = samples.len();
    let pushed = Arc::new(AtomicUsize::new(0));
    let manager = Arc::new(VoiceManager::new(
        Arc::new(ChunkedCapture {
            samples,
            pace,
            pushed: Arc::clone(&pushed),
        }),
        engine,
    ));
    let started_at = Instant::now();
    let partials = Arc::new(Mutex::new(Vec::new()));
    let sink_partials = Arc::clone(&partials);
    manager.set_event_sink(Arc::new(move |event: VoiceStateEvent| {
        if event.status != VoiceStatus::Recording || event.partial_text.is_empty() {
            return;
        }
        let mut seen = sink_partials.lock().expect("partials");
        let unchanged = seen
            .last()
            .is_some_and(|(_, text)| text == &event.partial_text);
        if !unchanged {
            let at_ms = u64::try_from(started_at.elapsed().as_millis()).unwrap_or(u64::MAX);
            seen.push((at_ms, event.partial_text));
        }
    }));

    let started = manager.start().expect("start");
    let deadline = Instant::now() + Duration::from_secs(30);
    while pushed.load(Ordering::SeqCst) < total && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    // Let at least three 200 ms partial polls observe the fully fed buffer before stopping.
    std::thread::sleep(Duration::from_millis(700));
    let final_text = manager.stop(&started.session_id).expect("stop").text;
    let partials = partials.lock().expect("partials").clone();
    LiveRun {
        partials,
        final_text,
    }
}

#[test]
fn sensevoice_streams_live_partials_before_stop() {
    let Some((_config, fixture_dir)) = resolve_harness_env() else {
        return;
    };
    // One cold engine for zh (exercises background pre-warm), then reuse it warm for en.
    let engine = Arc::new(SenseVoiceEngine::default());
    for (name, expected) in [("zh.wav", ZH_EXPECTED), ("en.wav", EN_EXPECTED)] {
        let clip = load_fixture_16k(&fixture_dir, name);
        let clip_ms = (clip.len() * 1_000 / DEFAULT_SAMPLE_RATE as usize) as u64;
        let run = run_live(Arc::clone(&engine), clip, Duration::from_millis(100));
        println!("[{name}] live partials (clip {clip_ms} ms):");
        for (at_ms, text) in &run.partials {
            println!("  t={at_ms}ms {text:?}");
        }
        println!("  final: {:?}", run.final_text);
        assert!(
            run.partials.len() >= 2,
            "{name}: expected live partials while recording, got {:?}",
            run.partials
        );
        assert!(
            run.partials[0].0 < clip_ms,
            "{name}: first partial arrived only after the clip ended"
        );
        assert_eq!(
            normalize_for_compare(&run.final_text),
            normalize_for_compare(expected),
            "{name}: final transcript regressed"
        );
    }

    // Leading and trailing -45 dBFS room tone around quiet (-20 dB) speech, fed at 4x real time:
    // the room tone must not emit partials, and speech must still stream and finish non-empty.
    let mut padded = pink_noise(32_000, -45.0);
    let zh_quiet: Vec<f32> = load_fixture_16k(&fixture_dir, "zh.wav")
        .into_iter()
        .map(|s| s * 0.1)
        .collect();
    padded.extend_from_slice(&zh_quiet);
    padded.extend_from_slice(&pink_noise(32_000, -45.0));
    let run = run_live(Arc::clone(&engine), padded, Duration::from_millis(25));
    println!("[zh -20dB + 2s pink -45dBFS each side] live partials:");
    for (at_ms, text) in &run.partials {
        println!("  t={at_ms}ms {text:?}");
    }
    println!("  final: {:?}", run.final_text);
    assert!(
        !run.partials.is_empty(),
        "quiet speech in room tone must stream"
    );
    assert!(!normalize_for_compare(&run.final_text).is_empty());
}

#[test]
fn sensevoice_streams_zero_partials_for_room_noise() {
    if resolve_harness_env().is_none() {
        return;
    }
    let engine = Arc::new(SenseVoiceEngine::default());
    // Silence plus the loudest white/pink/hum cases over both QA repro durations (3 s and 14 s).
    let cases: Vec<(String, Vec<f32>)> = room_noise_cases()
        .into_iter()
        .filter(|(name, _)| {
            name.contains("silence") || name.contains("-40") || name.contains("-30")
        })
        .collect();
    assert_eq!(cases.len(), 14);
    for (name, samples) in cases {
        let run = run_live(Arc::clone(&engine), samples, Duration::ZERO);
        println!(
            "[{name}] partials={} final={:?}",
            run.partials.len(),
            run.final_text
        );
        assert!(
            run.partials.is_empty(),
            "{name}: room noise must stream zero partials, got {:?}",
            run.partials
        );
        assert_eq!(run.final_text, "", "{name}: composer must stay empty");
    }
}

#[test]
fn partial_decode_latency_scales_with_buffer_length() {
    let Some((config, fixture_dir)) = resolve_harness_env() else {
        return;
    };
    let rate = DEFAULT_SAMPLE_RATE as usize;
    let mut speech = load_fixture_16k(&fixture_dir, "zh.wav");
    speech.extend_from_slice(&[0.0_f32; 4_800]);
    speech.extend_from_slice(&load_fixture_16k(&fixture_dir, "en.wav"));
    speech.extend_from_slice(&[0.0_f32; 4_800]);

    // Time-to-first-partial cost with and without `start()`'s background pre-warm.
    let cold = SenseVoiceEngine::default();
    let t0 = Instant::now();
    cold.try_transcribe(&config, &speech[..rate])
        .expect("cold try_transcribe")
        .expect("not busy");
    let cold_ms = t0.elapsed().as_millis();
    let t1 = Instant::now();
    cold.try_transcribe(&config, &speech[..rate])
        .expect("warm try_transcribe")
        .expect("not busy");
    let warm_ms = t1.elapsed().as_millis();
    println!("[first-partial] without_prewarm_1s_ms={cold_ms} with_prewarm_1s_ms={warm_ms}");

    let mut raw_decode_ms = Vec::new();
    for seconds in [5_usize, 15, 30, 60] {
        let len = seconds * rate;
        let mut clip = Vec::with_capacity(len);
        while clip.len() < len {
            let take = (len - clip.len()).min(speech.len());
            clip.extend_from_slice(&speech[..take]);
        }
        assert!(measure_speech_activity(&clip).is_speech);
        let started = Instant::now();
        let text = cold
            .try_transcribe(&config, &clip)
            .expect("try_transcribe")
            .expect("not busy");
        let decode_ms = started.elapsed().as_millis() as u64;
        raw_decode_ms.push(decode_ms);
        // Mirrors `voice::partial::next_interval`: clamp(2 * decode, 700 ms, 5 s).
        let interval_ms = (decode_ms * 2).clamp(700, 5_000);
        let duty_pct = decode_ms * 100 / (decode_ms + interval_ms).max(1);
        println!(
            "[latency] buffer={seconds}s decode_ms={decode_ms} next_interval_ms={interval_ms} duty={duty_pct}% chars={}",
            text.chars().count()
        );
        assert!(
            decode_ms < (seconds as u64) * 1_000,
            "{seconds}s decode must stay faster than real time"
        );
    }

    // Live-loop per-tick cost through `VoiceManager` (#3 Stage 1): once pause-aligned commits
    // freeze the prefix, each tick decodes only the uncommitted tail instead of `[0..buffered)`.
    let warm = Arc::new(SenseVoiceEngine::default());
    warm.prewarm(&config);
    for (seconds, raw_ms) in [5_usize, 15, 30, 60].into_iter().zip(raw_decode_ms) {
        let len = seconds * rate;
        let mut clip = Vec::with_capacity(len);
        while clip.len() < len {
            let take = (len - clip.len()).min(speech.len());
            clip.extend_from_slice(&speech[..take]);
        }
        let pushed = Arc::new(AtomicUsize::new(0));
        let (engine, probe) = ProbedEngine::new(Arc::clone(&warm));
        let manager = Arc::new(VoiceManager::new(
            Arc::new(ChunkedCapture {
                samples: clip,
                pace: Duration::from_millis(10), // 10x real time
                pushed: Arc::clone(&pushed),
            }),
            engine,
        ));
        let started = manager.start().expect("start");
        let deadline = Instant::now() + Duration::from_secs(30);
        while pushed.load(Ordering::SeqCst) < len && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(pushed.load(Ordering::SeqCst) >= len, "feeder stalled");
        // Let at least one post-feed partial poll decode the remaining tail before Stop.
        std::thread::sleep(Duration::from_millis(1_500));
        let transcript = manager.stop(&started.session_id).expect("stop");
        let commits = manager.last_commit_count();
        let probe = probe
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone();
        let (last_samples, last_ms) = probe.partials.last().copied().unwrap_or((0, 0));
        let max_ms = probe.partials.iter().map(|(_, ms)| *ms).max().unwrap_or(0);
        let (stop_samples, stop_ms) = probe.finals.last().copied().unwrap_or((0, 0));
        println!(
            "[latency-live] buffered={seconds}s commits={commits} ticks={} last_tick_decoded_s={:.1} last_tick_ms={last_ms} max_tick_ms={max_ms} stop_decoded_s={:.1} stop_ms={stop_ms} raw_full_buffer_ms={raw_ms}",
            probe.partials.len(),
            last_samples as f64 / rate as f64,
            stop_samples as f64 / rate as f64,
        );
        if seconds >= 30 {
            assert!(commits >= 1, "{seconds}s recording must commit segments");
            assert!(
                stop_samples < len,
                "Stop must decode only the tail, not the whole {seconds}s buffer"
            );
            assert!(
                max_ms < raw_ms,
                "live per-tick decode ({max_ms} ms) must stay below the raw {seconds}s decode ({raw_ms} ms)"
            );
        }
        assert!(!transcript.text.is_empty());
    }
}

// Regression test for #2: feeding >120 s of speech must latch `cap_reached` on live events and on
// the returned transcript, surface no error, join any in-flight partial decode, and still
// transcribe the full ~120 s captured buffer instead of discarding it. Feeds concatenated pinned
// clips in memory at ~100x real time; opens zero audio devices and sleeps no 120 s of wall time.
#[test]
fn recording_past_the_120s_cap_still_transcribes_the_captured_buffer() {
    let Some((_config, fixture_dir)) = resolve_harness_env() else {
        return;
    };
    let rate = DEFAULT_SAMPLE_RATE as usize;
    let target_samples = MAX_RECORDING_SAMPLES + 10 * rate;
    let zh = load_fixture_16k(&fixture_dir, "zh.wav");
    let en = load_fixture_16k(&fixture_dir, "en.wav");
    let pause = vec![0.0_f32; rate * 3 / 10];
    let mut pcm = Vec::with_capacity(target_samples + zh.len() + en.len() + pause.len() * 2);
    let mut take_en = false;
    while pcm.len() < target_samples {
        let clip = if take_en { &en } else { &zh };
        take_en = !take_en;
        pcm.extend_from_slice(clip);
        pcm.extend_from_slice(&pause);
    }

    let pushed = Arc::new(AtomicUsize::new(0));
    let capture = Arc::new(ChunkedCapture {
        samples: pcm,
        pace: Duration::from_millis(1),
        pushed: Arc::clone(&pushed),
    });
    let (engine, stats) = RecordingEngine::new(Arc::new(SenseVoiceEngine::default()));
    let manager = Arc::new(VoiceManager::new(capture, engine));
    type SeenEvent = (VoiceStatus, bool, Option<VoiceError>);
    let events: Arc<Mutex<Vec<SeenEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink_events = Arc::clone(&events);
    manager.set_event_sink(Arc::new(move |event: VoiceStateEvent| {
        sink_events
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push((event.status, event.cap_reached, event.error));
    }));

    let started = manager.start().expect("start");
    let deadline = Instant::now() + Duration::from_secs(30);
    while pushed.load(Ordering::SeqCst) < target_samples && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(5));
    }
    let fed = pushed.load(Ordering::SeqCst);
    assert!(fed >= target_samples, "feeder stalled at {fed} samples");
    // Let the 100 ms ticker observe the cap before the renderer would auto-stop.
    std::thread::sleep(Duration::from_millis(250));

    let t_stop = Instant::now();
    let transcript = manager
        .stop(&started.session_id)
        .expect("stop after cap must transcribe, not fail");
    let stop_wall_ms = t_stop.elapsed().as_millis() as u64;
    let commits = manager.last_commit_count();
    let seen = events
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    let stats = stats
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();

    let saw_cap_event = seen
        .iter()
        .any(|(status, cap, _)| *status == VoiceStatus::Recording && *cap);
    let errors: Vec<&VoiceError> = seen.iter().filter_map(|(_, _, e)| e.as_ref()).collect();
    println!(
        "[cap>120s] fed_s={} duration_ms={} cap_event={saw_cap_event} transcript.cap_reached={} commits={commits} chars={} partial_completed={} final_calls={} stop_wall_ms={stop_wall_ms} stop_decode_ms={} join_ms={}",
        fed / rate,
        transcript.duration_ms,
        transcript.cap_reached,
        transcript.text.chars().count(),
        stats.partial_completed,
        stats.final_calls,
        transcript.elapsed_ms,
        stop_wall_ms.saturating_sub(transcript.elapsed_ms),
    );

    assert!(
        saw_cap_event,
        "recording events must report cap_reached=true"
    );
    assert!(
        errors.is_empty(),
        "cap must not surface an error: {errors:?}"
    );
    assert!(
        transcript.cap_reached,
        "VoiceTranscript must report cap_reached=true"
    );
    assert_eq!(
        transcript.duration_ms,
        (MAX_RECORDING_SECONDS * 1_000) as u64,
        "captured duration must be capped at {MAX_RECORDING_SECONDS}s"
    );
    assert!(
        !normalize_for_compare(&transcript.text).is_empty(),
        "captured audio must be transcribed, not discarded"
    );
    assert_eq!(stats.final_calls, 1, "Stop must decode the buffer once");
}
