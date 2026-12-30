use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use agent_studio_lib::voice::types::{
    VoiceError, VoiceModelConfig, VoiceTranscript, DEFAULT_SAMPLE_RATE,
};
use agent_studio_lib::voice::{
    SpeechDetector, VoiceEngine, VoiceManager, VoiceStateEvent, VoiceStatus,
};
use serde::Serialize;

use super::metrics::{
    mean_f64, percentile_f64, CadenceSummary, EngineCallStats, PartialSequenceStats,
};
use super::pace_capture::{lock, mock_resource_dir, PaceCapture};

pub(super) struct RecordingEngine {
    inner: Arc<dyn VoiceEngine>,
    pub stats: Arc<Mutex<EngineCallStats>>,
}

impl RecordingEngine {
    pub(super) fn new(inner: Arc<dyn VoiceEngine>) -> (Arc<Self>, Arc<Mutex<EngineCallStats>>) {
        let stats = Arc::new(Mutex::new(EngineCallStats::default()));
        (
            Arc::new(Self {
                inner,
                stats: Arc::clone(&stats),
            }),
            stats,
        )
    }
}

impl VoiceEngine for RecordingEngine {
    fn transcribe(&self, config: &VoiceModelConfig, samples: &[f32]) -> Result<String, VoiceError> {
        let t0 = Instant::now();
        let result = self.inner.transcribe(config, samples);
        let ms = t0.elapsed().as_millis() as u64;
        let mut s = lock(&self.stats);
        s.final_calls += 1;
        s.final_decode_ms_sum += ms;
        result
    }

    fn prewarm(&self, config: &VoiceModelConfig) {
        self.inner.prewarm(config);
    }

    // Must forward: the live loop's partial and Stop gates come from the wrapped engine's VAD.
    fn create_speech_detector(&self, config: &VoiceModelConfig) -> Option<Box<dyn SpeechDetector>> {
        self.inner.create_speech_detector(config)
    }

    fn try_transcribe(
        &self,
        config: &VoiceModelConfig,
        samples: &[f32],
    ) -> Result<Option<String>, VoiceError> {
        let t0 = Instant::now();
        let result = self.inner.try_transcribe(config, samples);
        let ms = t0.elapsed().as_millis() as u64;
        let input_len = samples.len();
        let mut s = lock(&self.stats);
        s.partial_attempts += 1;
        match &result {
            Ok(Some(_)) => {
                s.partial_completed += 1;
                s.partial_decode_ms_sum += ms;
                s.partial_decode_ms_max = s.partial_decode_ms_max.max(ms);
                s.last_partial_decoded_samples = input_len;
            }
            Ok(None) => s.partial_busy_skips += 1,
            Err(_) => s.partial_errors += 1,
        }
        result
    }
}

#[derive(Clone, Debug)]
pub(super) struct LiveLoopOptions {
    pub pace: Duration,
    pub feed_limit_samples: Option<usize>,
    pub wait_min_partial_decodes: usize,
    // Explicit settle ONLY for non-stop-latency tests; keep 0 for stop wall / unreflected tail runs.
    pub extra_wait_after_feed_ms: u64,
    pub max_wait_ms: u64,
}

impl Default for LiveLoopOptions {
    fn default() -> Self {
        Self {
            pace: Duration::from_millis(100),
            feed_limit_samples: None,
            wait_min_partial_decodes: 0,
            extra_wait_after_feed_ms: 0,
            max_wait_ms: 45_000,
        }
    }
}

#[derive(Clone)]
struct PartialRecord {
    wall_ms: u64,
    audio_buffered_samples: usize,
    partial_decoded_samples: usize,
    text: String,
}

struct Recorder {
    saw_initial_event: bool,
    last_partial_text: String,
    saw_non_recording_state: bool,
    partials: Vec<PartialRecord>,
    stale_after_terminal: usize,
}

#[derive(Debug, Clone, Serialize)]
pub(super) struct LiveRunReport {
    pub pace_ms: u64,
    pub audio_total_samples: usize,
    pub feed_limit_samples: usize,
    pub pre_stop_audio_buffered_samples: usize,
    pub pre_stop_last_partial_decoded_samples: usize,
    pub post_stop_last_partial_decoded_samples: usize,
    pub stop_request_wall_ms: u64,
    pub feed_complete_wall_ms: Option<u64>,
    pub stop_wall_ms: u64,
    pub stop_decode_ms: u64,
    pub stop_join_and_overhead_ms: u64,
    pub transcript_audio_duration_ms: u64,
    pub unreflected_tail_at_stop_call_ms: f64,
    pub unreflected_tail_at_stop_return_ms: f64,
    pub first_non_empty_partial_wall_ms: Option<u64>,
    pub speech_onset_ttfp_audio_ms: Option<f64>,
    pub speech_onset_ttfp_wall_ms: Option<f64>,
    pub partial_decode_duty_pct: f64,
    pub cadence: CadenceSummary,
    pub stale_recording_events_after_terminal: usize,
    pub wait_deadline_hit: bool,
    pub engine_stats: EngineCallStats,
    pub final_text: String,
    pub stop_error: Option<String>,
    pub partial_texts: Vec<String>,
    pub sequence: PartialSequenceStats,
}

pub(super) fn audio_ms(samples: usize) -> f64 {
    samples as f64 * 1_000.0 / DEFAULT_SAMPLE_RATE as f64
}

fn install_event_sink(
    manager: &Arc<VoiceManager>,
    recorder: &Arc<Mutex<Recorder>>,
    stats: &Arc<Mutex<EngineCallStats>>,
    pushed: &Arc<AtomicUsize>,
    clock: Instant,
) {
    let r_sink = Arc::clone(recorder);
    let s_sink = Arc::clone(stats);
    let p_sink = Arc::clone(pushed);
    manager.set_event_sink(Arc::new(move |event: VoiceStateEvent| {
        let wall_ms = clock.elapsed().as_millis() as u64;
        let mut r = lock(&r_sink);
        if event.status != VoiceStatus::Recording {
            r.saw_non_recording_state = true;
            return;
        }
        if !r.saw_initial_event {
            r.saw_initial_event = true;
            r.last_partial_text = event.partial_text;
            return;
        }
        if r.saw_non_recording_state {
            r.stale_after_terminal += 1;
            return;
        }
        // 100 ms ticker echoes unchanged partial_text for level/elapsed; keep only real text deltas
        // (including non-empty -> empty transitions from partial publish).
        if event.partial_text == r.last_partial_text {
            return;
        }
        r.last_partial_text = event.partial_text.clone();
        let decoded_samples = lock(&s_sink).last_partial_decoded_samples;
        r.partials.push(PartialRecord {
            wall_ms,
            audio_buffered_samples: p_sink.load(Ordering::SeqCst),
            partial_decoded_samples: decoded_samples,
            text: event.partial_text,
        });
    }));
}

fn wait_for_feed(
    pushed: &Arc<AtomicUsize>,
    feed_limit: usize,
    stats: &Arc<Mutex<EngineCallStats>>,
    options: &LiveLoopOptions,
    clock: Instant,
) -> (Option<u64>, bool) {
    let deadline = clock + Duration::from_millis(options.max_wait_ms);
    let mut feed_complete_ms: Option<u64> = None;
    loop {
        if pushed.load(Ordering::SeqCst) >= feed_limit {
            let now_ms = clock.elapsed().as_millis() as u64;
            let fed_at = *feed_complete_ms.get_or_insert(now_ms);
            let waited_ok = now_ms >= fed_at + options.extra_wait_after_feed_ms;
            let decodes_ok = lock(stats).partial_completed >= options.wait_min_partial_decodes;
            if waited_ok && decodes_ok {
                return (feed_complete_ms, false);
            }
        }
        if Instant::now() >= deadline {
            return (feed_complete_ms, true);
        }
        std::thread::sleep(Duration::from_millis(3));
    }
}

fn build_cadence(partials: &[PartialRecord]) -> CadenceSummary {
    let lags: Vec<u64> = partials
        .iter()
        .filter(|p| !p.text.is_empty())
        .map(|p| {
            (audio_ms(p.audio_buffered_samples) - audio_ms(p.partial_decoded_samples)).max(0.0)
                as u64
        })
        .collect();
    let intervals: Vec<u64> = partials
        .windows(2)
        .filter(|w| !w[0].text.is_empty() && !w[1].text.is_empty())
        .map(|w| w[1].wall_ms.saturating_sub(w[0].wall_ms))
        .collect();
    CadenceSummary {
        partial_audio_lag_p50_ms: percentile_f64(&lags, 0.5),
        partial_audio_lag_p95_ms: percentile_f64(&lags, 0.95),
        max_partial_audio_lag_ms: lags.iter().max().map(|&m| m as f64),
        mean_partial_audio_lag_ms: mean_f64(&lags),
        inter_partial_interval_p50_ms: percentile_f64(&intervals, 0.5),
        inter_partial_interval_p95_ms: percentile_f64(&intervals, 0.95),
        max_inter_partial_interval_ms: intervals.iter().max().map(|&m| m as f64),
    }
}

fn first_partial_timing(
    partials: &[PartialRecord],
    speech_onset_sample: usize,
    log: &[(usize, u64)],
) -> (Option<u64>, Option<f64>, Option<f64>) {
    let first = partials.iter().find(|p| !p.text.is_empty());
    let wall = first.map(|p| p.wall_ms);
    let ttfp_audio =
        first.map(|p| audio_ms(p.audio_buffered_samples) - audio_ms(speech_onset_sample));
    let onset_t = log
        .iter()
        .find(|(c, _)| *c >= speech_onset_sample)
        .map(|(_, t)| *t);
    let ttfp_wall = match (wall, onset_t) {
        (Some(w), Some(o)) => Some(w as f64 - o as f64),
        _ => None,
    };
    (wall, ttfp_audio, ttfp_wall)
}

struct AssembleArgs {
    options: LiveLoopOptions,
    total_samples: usize,
    feed_limit: usize,
    pre_samples: usize,
    pre_decoded: usize,
    post_decoded: usize,
    stop_wall_ms: u64,
    stop_request_wall_ms: u64,
    feed_complete_wall_ms: Option<u64>,
    stop_result: Result<VoiceTranscript, VoiceError>,
    wait_deadline_hit: bool,
    speech_onset_sample: usize,
    recorder: Arc<Mutex<Recorder>>,
    push_log: Arc<Mutex<Vec<(usize, u64)>>>,
    stats: Arc<Mutex<EngineCallStats>>,
}

fn assemble_report(args: AssembleArgs) -> LiveRunReport {
    let (partials, stale) = {
        let r = lock(&args.recorder);
        (r.partials.clone(), r.stale_after_terminal)
    };
    let texts: Vec<String> = partials.iter().map(|p| p.text.clone()).collect();
    let log = lock(&args.push_log);
    let (first_wall, ttfp_audio, ttfp_wall) =
        first_partial_timing(&partials, args.speech_onset_sample, &log);
    drop(log);
    let engine_stats = lock(&args.stats).clone();
    let stop_decode_ms = args.stop_result.as_ref().map(|t| t.elapsed_ms).unwrap_or(0);
    let transcript_audio_duration_ms = args
        .stop_result
        .as_ref()
        .map(|t| t.duration_ms)
        .unwrap_or(0);
    let final_text = args
        .stop_result
        .as_ref()
        .map(|t| t.text.clone())
        .unwrap_or_default();
    let sequence = super::metrics::analyze_partial_sequence(&texts, &final_text);
    LiveRunReport {
        pace_ms: args.options.pace.as_millis() as u64,
        audio_total_samples: args.total_samples,
        feed_limit_samples: args.feed_limit,
        pre_stop_audio_buffered_samples: args.pre_samples,
        pre_stop_last_partial_decoded_samples: args.pre_decoded,
        post_stop_last_partial_decoded_samples: args.post_decoded,
        stop_request_wall_ms: args.stop_request_wall_ms,
        feed_complete_wall_ms: args.feed_complete_wall_ms,
        stop_wall_ms: args.stop_wall_ms,
        stop_decode_ms,
        stop_join_and_overhead_ms: args.stop_wall_ms.saturating_sub(stop_decode_ms),
        transcript_audio_duration_ms,
        unreflected_tail_at_stop_call_ms: audio_ms(
            args.pre_samples.saturating_sub(args.pre_decoded),
        ),
        unreflected_tail_at_stop_return_ms: audio_ms(
            args.pre_samples.saturating_sub(args.post_decoded),
        ),
        first_non_empty_partial_wall_ms: first_wall,
        speech_onset_ttfp_audio_ms: ttfp_audio,
        speech_onset_ttfp_wall_ms: ttfp_wall,
        partial_decode_duty_pct: (engine_stats.partial_decode_ms_sum as f64 * 100.0)
            / (args.stop_request_wall_ms.max(1) as f64),
        cadence: build_cadence(&partials),
        stale_recording_events_after_terminal: stale,
        wait_deadline_hit: args.wait_deadline_hit,
        engine_stats,
        stop_error: args.stop_result.err().map(|e| format!("{e:?}")),
        partial_texts: texts,
        final_text,
        sequence,
    }
}

pub(super) fn run_live_loop(
    engine: Arc<dyn VoiceEngine>,
    samples: Vec<f32>,
    speech_onset_sample: usize,
    options: LiveLoopOptions,
) -> LiveRunReport {
    let total_samples = samples.len();
    let feed_limit = options
        .feed_limit_samples
        .unwrap_or(total_samples)
        .min(total_samples);
    let clock = Instant::now();
    let pushed = Arc::new(AtomicUsize::new(0));
    let push_log: Arc<Mutex<Vec<(usize, u64)>>> = Arc::new(Mutex::new(Vec::new()));
    let capture = Arc::new(PaceCapture {
        samples: Arc::new(samples),
        chunk_samples: (DEFAULT_SAMPLE_RATE as usize) / 10,
        pace: options.pace,
        feed_limit_samples: feed_limit,
        pushed: Arc::clone(&pushed),
        push_log: Arc::clone(&push_log),
        clock,
    });
    let (recording_engine, stats) = RecordingEngine::new(engine);
    let manager = Arc::new(VoiceManager::new(capture, recording_engine));
    let recorder = Arc::new(Mutex::new(Recorder {
        saw_initial_event: false,
        last_partial_text: String::new(),
        saw_non_recording_state: false,
        partials: Vec::new(),
        stale_after_terminal: 0,
    }));
    install_event_sink(&manager, &recorder, &stats, &pushed, clock);
    manager.set_resource_dir(Some(mock_resource_dir()));
    let started = manager.start().expect("start loop");
    let (feed_complete_wall_ms, wait_deadline_hit) =
        wait_for_feed(&pushed, feed_limit, &stats, &options, clock);

    let pre_samples = pushed.load(Ordering::SeqCst);
    let pre_decoded = lock(&stats).last_partial_decoded_samples;
    let stop_request_wall_ms = clock.elapsed().as_millis() as u64;
    let t_stop = Instant::now();
    let stop_result = manager.stop(&started.session_id);
    let stop_wall_ms = t_stop.elapsed().as_millis() as u64;
    let post_decoded = lock(&stats).last_partial_decoded_samples;
    drop(manager);

    assemble_report(AssembleArgs {
        options,
        total_samples,
        feed_limit,
        pre_samples,
        pre_decoded,
        post_decoded,
        stop_wall_ms,
        stop_request_wall_ms,
        feed_complete_wall_ms,
        stop_result,
        wait_deadline_hit,
        speech_onset_sample,
        recorder,
        push_log,
        stats,
    })
}
