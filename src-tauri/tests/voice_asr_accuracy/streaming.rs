use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use agent_studio_lib::voice::capture::measure_speech_activity;
use agent_studio_lib::voice::types::DEFAULT_SAMPLE_RATE;
use agent_studio_lib::voice::{
    samples_to_ms, AudioCapture, CaptureBuffer, CaptureStream, OfflineAsrEngine, VoiceEngine,
    VoiceError, VoiceManager, VoiceModelConfig, VoiceStateEvent, VoiceStatus,
};

use super::live_loop::RecordingEngine;
use super::script_scoring::{
    assert_script_match_except_disputed, canonical_compact, canonical_tokens, find_core_ends,
    is_disputed_word_token, match_script_with_disputed, score_against_script,
    DISPUTED_BASELINE_WORD, DISPUTED_SCRIPT_WORD,
};
use super::synth::{pink_noise, room_noise_cases};
use super::wav::load_fixture_16k;
use super::{normalize_for_compare, resolve_harness_env, EN_SCRIPT, ZH_SCRIPT};

const CHUNK_SAMPLES: usize = DEFAULT_SAMPLE_RATE as usize / 10;

#[derive(Default)]
pub(super) struct ChunkedCapture {
    pub(super) samples: Vec<f32>,
    pub(super) pace: Duration,
    pub(super) pushed: Arc<AtomicUsize>,
    pub(super) active: Arc<OnceLock<Arc<Mutex<CaptureBuffer>>>>,
}

#[derive(Default, Clone)]
pub(super) struct DecodeProbe {
    pub(super) partials: Vec<(usize, u64)>,
    pub(super) finals: Vec<(usize, u64)>,
}

pub(super) struct ProbedEngine {
    inner: Arc<OfflineAsrEngine>,
    probe: Arc<Mutex<DecodeProbe>>,
    suppress_detector: bool,
}

impl ProbedEngine {
    pub(super) fn new(inner: Arc<OfflineAsrEngine>) -> (Arc<Self>, Arc<Mutex<DecodeProbe>>) {
        Self::build(inner, false)
    }

    // Simulates a missing/corrupt `silero_vad.onnx` so `VoiceManager` takes the energy fallback.
    pub(super) fn without_detector(
        inner: Arc<OfflineAsrEngine>,
    ) -> (Arc<Self>, Arc<Mutex<DecodeProbe>>) {
        Self::build(inner, true)
    }

    fn build(
        inner: Arc<OfflineAsrEngine>,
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
        let _ = self.active.set(Arc::clone(&buffer));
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

fn run_live(engine: Arc<OfflineAsrEngine>, samples: Vec<f32>, pace: Duration) -> LiveRun {
    let total = samples.len();
    let pushed = Arc::new(AtomicUsize::new(0));
    let manager = Arc::new(VoiceManager::new(
        Arc::new(ChunkedCapture {
            samples,
            pace,
            pushed: Arc::clone(&pushed),
            ..Default::default()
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
    std::thread::sleep(Duration::from_millis(700));
    let final_text = manager.stop(&started.session_id).expect("stop").text;
    let partials = partials.lock().expect("partials").clone();
    LiveRun {
        partials,
        final_text,
    }
}

#[test]
fn offline_asr_streams_live_partials_before_stop() {
    let Some((_config, fixture_dir)) = resolve_harness_env() else {
        return;
    };
    let engine = Arc::new(OfflineAsrEngine::default());
    for (name, expected) in [("zh.wav", ZH_SCRIPT), ("en.wav", EN_SCRIPT)] {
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
        // Narrow digit-normalized upstream-script gate (only gold<->code tolerated, max 1).
        assert_script_match_except_disputed(name, expected, &run.final_text, 1);
    }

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
fn offline_asr_streams_zero_partials_for_room_noise() {
    if resolve_harness_env().is_none() {
        return;
    }
    let engine = Arc::new(OfflineAsrEngine::default());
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

    let cold = OfflineAsrEngine::default();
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
    let warm = Arc::new(OfflineAsrEngine::default());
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
                ..Default::default()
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

#[test]
fn continuous_dictation_past_two_minutes_commits_full_transcript_with_bounded_memory() {
    const TWO_MINUTES_MS: u64 = 120_000;
    let Some((_config, fixture_dir)) = resolve_harness_env() else {
        return;
    };
    let rate = DEFAULT_SAMPLE_RATE as usize;
    let zh = load_fixture_16k(&fixture_dir, "zh.wav");
    let en = load_fixture_16k(&fixture_dir, "en.wav");
    let pause = vec![0.0_f32; rate * 3 / 10];
    let (pairs, pairs_mode) = std::env::var("AGENT_STUDIO_VOICE_CONTINUOUS_PAIRS")
        .ok()
        .and_then(|value| value.parse::<usize>().ok())
        .map_or((10, "default"), |value| (value.max(10), "custom"));
    let mut pcm = Vec::new();
    for _ in 0..pairs {
        for clip in [&zh, &en] {
            pcm.extend_from_slice(clip);
            pcm.extend_from_slice(&pause);
        }
    }
    pcm.resize(pcm.len() + rate * 7 / 10, 0.0);
    let target_samples = pcm.len();
    assert!(
        samples_to_ms(target_samples) > TWO_MINUTES_MS,
        "fixture stream must exceed two minutes"
    );

    let pushed = Arc::new(AtomicUsize::new(0));
    let capture = Arc::new(ChunkedCapture {
        samples: pcm,
        pace: Duration::from_millis(10), // 10x real time
        pushed: Arc::clone(&pushed),
        ..Default::default()
    });
    let active = Arc::clone(&capture.active);
    let (engine, stats) = RecordingEngine::new(Arc::new(OfflineAsrEngine::default()));
    let manager = Arc::new(VoiceManager::new(capture, engine));
    type SeenEvent = (VoiceStatus, Option<VoiceError>);
    let events: Arc<Mutex<Vec<SeenEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let sink_events = Arc::clone(&events);
    manager.set_event_sink(Arc::new(move |event: VoiceStateEvent| {
        sink_events
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push((event.status, event.error));
    }));

    let retained = || {
        active.get().map(|buffer| {
            buffer
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .retained_samples()
        })
    };
    let started = manager.start().expect("start");
    let mut peak_retained = 0;
    let deadline = Instant::now() + Duration::from_secs(60u64.max(pairs as u64 * 10));
    let mut fed_at: Option<Instant> = None;
    while Instant::now() < deadline {
        if let Some(current) = retained() {
            peak_retained = peak_retained.max(current);
        }
        if pushed.load(Ordering::SeqCst) >= target_samples {
            let since = *fed_at.get_or_insert_with(Instant::now);
            // Give the partial worker a couple of polls to observe the final pause boundary.
            if since.elapsed() >= Duration::from_millis(600) {
                break;
            }
        }
        assert_eq!(
            manager.state().status,
            VoiceStatus::Recording,
            "recording must not auto-stop past two minutes"
        );
        std::thread::sleep(Duration::from_millis(20));
    }
    let fed = pushed.load(Ordering::SeqCst);
    assert_eq!(fed, target_samples, "feeder stalled at {fed} samples");
    let retained_before_stop = retained().unwrap_or(0);
    assert_eq!(manager.state().status, VoiceStatus::Recording);

    let t_stop = Instant::now();
    let transcript = manager.stop(&started.session_id).expect("stop");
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

    let errors: Vec<&VoiceError> = seen.iter().filter_map(|(_, e)| e.as_ref()).collect();
    let normalized = normalize_for_compare(&transcript.text);
    println!(
        "[continuous>120s] fed_s={} duration_ms={} commits={commits} peak_retained_s={:.1} retained_before_stop_s={:.1} chars={} partial_completed={} final_calls={} stop_wall_ms={stop_wall_ms} stop_decode_ms={}",
        target_samples / rate,
        transcript.duration_ms,
        peak_retained as f64 / rate as f64,
        retained_before_stop as f64 / rate as f64,
        transcript.text.chars().count(),
        stats.partial_completed,
        stats.final_calls,
        transcript.elapsed_ms,
    );

    assert!(
        errors.is_empty(),
        "continuous recording must not surface an error: {errors:?}"
    );
    assert_eq!(transcript.duration_ms, samples_to_ms(target_samples));
    assert!(transcript.duration_ms > TWO_MINUTES_MS);
    assert!(
        commits >= 1,
        "a >2 min dictation must commit segments while recording"
    );
    assert!(
        peak_retained <= 45 * rate,
        "capture buffer must stay O(tail), peaked at {:.1}s of {}s",
        peak_retained as f64 / rate as f64,
        target_samples / rate
    );
    assert!(
        retained_before_stop <= 25 * rate,
        "committed PCM must be discarded before Stop, retained {:.1}s",
        retained_before_stop as f64 / rate as f64
    );
    // Homophone-tolerant cores (`开饭`/`开放` vary across decodes) scored digit-normalized against
    // the upstream scripts; the disputed final word (`gold`/`code`) is handled explicitly per clip
    // (immediately-after-core token must be one of them, counted/surfaced; anything else fails).
    // Every one of the `2 * pairs` clips must survive all commit seams, opening & closing intact.
    let canonical_text = canonical_compact(&transcript.text);
    let tokens = canonical_tokens(&transcript.text);
    let zh_core_src = "早上9点至下午5点";
    let zh_core = canonical_compact(zh_core_src);
    let en_tokens = canonical_tokens(EN_SCRIPT);
    assert_eq!(
        en_tokens.last().map(String::as_str),
        Some(DISPUTED_SCRIPT_WORD)
    );
    let en_core_tokens = &en_tokens[..en_tokens.len() - 1];
    let en_core = canonical_compact(
        EN_SCRIPT
            .strip_suffix(&format!("{DISPUTED_SCRIPT_WORD}."))
            .expect("EN_SCRIPT ends with disputed script word."),
    );
    assert_eq!(
        canonical_text.matches(&zh_core).count(),
        pairs,
        "zh clips lost across commit seams: {}",
        transcript.text
    );
    assert_eq!(
        canonical_text.matches(&en_core).count(),
        pairs,
        "en clips lost across commit seams: {}",
        transcript.text
    );
    assert_eq!(
        find_core_ends(&tokens, &canonical_tokens(zh_core_src)).len(),
        pairs,
        "zh clip cores lost across commit seams (token stream): {}",
        transcript.text
    );
    let en_core_ends = find_core_ends(&tokens, en_core_tokens);
    assert_eq!(
        en_core_ends.len(),
        pairs,
        "en clip cores lost across commit seams (token stream): {}",
        transcript.text
    );
    let mut disputed_closes = 0usize;
    for (idx, end) in en_core_ends.iter().enumerate() {
        let closing = tokens
            .get(*end)
            .map(String::as_str)
            .unwrap_or("<end-of-transcript>");
        assert!(
            is_disputed_word_token(closing),
            "en clip #{idx} closing word lost/unexpected ({closing:?}) after core: {}",
            transcript.text
        );
        disputed_closes += usize::from(closing == DISPUTED_BASELINE_WORD);
    }
    assert!(
        canonical_text.starts_with(&canonical_compact(ZH_SCRIPT)),
        "opening phrase lost: {}",
        transcript.text
    );
    let tail = canonical_text
        .rsplit_once(&en_core)
        .map(|(_, rest)| rest)
        .expect("closing en clip present");
    let raw_tail = normalized
        .rsplit_once(&normalize_for_compare(
            EN_SCRIPT
                .strip_suffix(&format!("{DISPUTED_SCRIPT_WORD}."))
                .expect("suffix"),
        ))
        .map(|(_, rest)| rest)
        .unwrap_or("<no-core>");
    assert!(
        tail.len() >= 4,
        "closing tail truncated after `{en_core}`: {}",
        transcript.text
    );
    let full_script = [ZH_SCRIPT, EN_SCRIPT].repeat(pairs).join(" ");
    let full_score = score_against_script(&full_script, &transcript.text);
    let full_match = match_script_with_disputed(&full_script, &transcript.text);
    println!(
        "[continuous>120s] diagnostic pairs={pairs} ({pairs_mode}) seams: closing_word code(disputed)={disputed_closes}/{pairs} gold={}/{pairs} closing_compact_tail={tail:?} raw_tail_len={} | full-script raw_cer/wer={:.4}/{:.4} norm_cer/wer/tok={:.4}/{:.4}/{:.4} disputed_subst={} mismatches={}",
        pairs - disputed_closes,
        raw_tail.len(),
        full_score.raw_char_cer,
        full_score.raw_word_wer,
        full_score.norm_char_cer,
        full_score.norm_word_wer,
        full_score.norm_token_cer,
        full_match.disputed_substitutions,
        full_match.mismatch_count,
    );
    assert_eq!(stats.final_calls, 1, "Stop must decode the tail once");
}
