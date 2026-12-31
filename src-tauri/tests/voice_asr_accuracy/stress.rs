use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use agent_studio_lib::voice::capture::measure_speech_activity;
use agent_studio_lib::voice::{OfflineAsrEngine, VoiceEngine};
use serde::Serialize;

use super::live_loop::{run_live_loop, LiveLoopOptions, LiveRunReport};
use super::metrics::{char_cer, DistanceScore};
use super::script_scoring::{match_script_with_disputed, score_against_script};
use super::stress_gate::{
    click_gate_sweep, latch_curve_gate_points, overlay_at, snr_gate_sweep, speech_onset_sample,
    swell_gate_points, GatePoint,
};
use super::synth::{
    attenuate, click_train_with_floor, melodic_sweep, mix_at_snr, pink_noise, scale_to_dbfs,
    swelling_pink_noise,
};
use super::wav::load_fixture_16k;
use super::ZH_SCRIPT;

#[derive(Debug, Clone, Serialize)]
pub(super) struct NonSpeechModelCase {
    pub label: String,
    pub category: String,
    pub gate_pass_final_clip: bool,
    pub partial_attempts: usize,
    pub partial_completed_decodes: usize,
    pub partial_events_total: usize,
    pub partial_nonempty_events: usize,
    pub had_partial_text: bool,
    pub final_nonempty: bool,
    pub final_chars: usize,
    pub final_text: String,
    pub stop_wall_ms: u64,
    pub stop_decode_ms: u64,
    pub pace_ms: u64,
}

fn to_non_speech_case(
    label: String,
    category: &str,
    pcm: Vec<f32>,
    report: LiveRunReport,
) -> NonSpeechModelCase {
    let gate_pass_final_clip = measure_speech_activity(&pcm).is_speech;
    let final_chars = report
        .final_text
        .chars()
        .filter(|c| c.is_alphanumeric())
        .count();
    let partial_nonempty_events = report.sequence.non_empty_events;
    NonSpeechModelCase {
        label,
        category: category.to_string(),
        gate_pass_final_clip,
        partial_attempts: report.engine_stats.partial_attempts,
        partial_completed_decodes: report.engine_stats.partial_completed,
        partial_events_total: report.sequence.partial_events,
        partial_nonempty_events,
        had_partial_text: partial_nonempty_events > 0,
        final_nonempty: report.final_text.chars().any(char::is_alphanumeric),
        final_chars,
        final_text: report.final_text,
        stop_wall_ms: report.stop_wall_ms,
        stop_decode_ms: report.stop_decode_ms,
        pace_ms: report.pace_ms,
    }
}

#[derive(Debug, Clone, Serialize)]
pub(super) struct QuietSpeechRecallCase {
    pub label: String,
    pub gate_pass_final_clip: bool,
    pub partial_completed_decodes: usize,
    pub final_nonempty: bool,
    pub cer: DistanceScore,
    pub exact_normalized_match: bool,
    pub digit_norm_char_cer: f64,
    pub digit_norm_word_wer: f64,
    pub exact_match_without_disputed: bool,
    pub disputed_substitutions: usize,
    pub stop_wall_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
pub(super) struct StressAggregate {
    pub non_speech_model_cases: usize,
    pub non_speech_gate_pass_final_rate: f64,
    pub non_speech_partial_attempt_rate: f64,
    pub non_speech_partial_decode_rate: f64,
    pub false_partial_session_rate: f64,
    pub committed_false_session_rate: f64,
    pub committed_false_alnum_chars_total: usize,
    pub quiet_recall_cases: usize,
    pub quiet_final_nonempty_recall_rate: f64,
    pub quiet_exact_match_rate: f64,
    pub quiet_mean_char_cer: f64,
}

#[derive(Debug, Clone, Serialize)]
pub(super) struct NamedLiveRun {
    pub label: String,
    pub cer_vs_reference_rate: f64,
    pub digit_norm_char_cer: f64,
    pub digit_norm_word_wer: f64,
    pub exact_match_without_disputed: bool,
    pub disputed_substitutions: usize,
    pub report: LiveRunReport,
}

#[derive(Debug, Clone, Serialize)]
pub(super) struct StressBaselineReport {
    pub summary: StressAggregate,
    pub realtime_m1_runs: Vec<NamedLiveRun>,
    pub non_speech_cases: Vec<NonSpeechModelCase>,
    pub quiet_speech_recall: Vec<QuietSpeechRecallCase>,
    pub click_gate_sweep: Vec<GatePoint>,
    pub latch_curve_gate_points: Vec<GatePoint>,
    pub snr_gate_sweep: Vec<GatePoint>,
    pub swell_and_music_gate_points: Vec<GatePoint>,
}

fn run_accel_non_speech(
    engine: Arc<dyn VoiceEngine>,
    label: String,
    category: &str,
    pcm: Vec<f32>,
) -> NonSpeechModelCase {
    let report = run_live_loop(
        engine,
        pcm.clone(),
        speech_onset_sample(&pcm),
        LiveLoopOptions {
            pace: Duration::from_millis(25),
            extra_wait_after_feed_ms: 0,
            max_wait_ms: 30_000,
            ..LiveLoopOptions::default()
        },
    );
    to_non_speech_case(label, category, pcm, report)
}

fn run_recall_case(
    engine: Arc<dyn VoiceEngine>,
    label: String,
    pcm: Vec<f32>,
) -> QuietSpeechRecallCase {
    let gate_pass = measure_speech_activity(&pcm).is_speech;
    let report = run_live_loop(
        engine,
        pcm,
        0,
        LiveLoopOptions {
            pace: Duration::from_millis(25),
            extra_wait_after_feed_ms: 0,
            max_wait_ms: 30_000,
            ..LiveLoopOptions::default()
        },
    );
    let cer = char_cer(ZH_SCRIPT, &report.final_text);
    let exact =
        super::normalize_for_compare(&report.final_text) == super::normalize_for_compare(ZH_SCRIPT);
    let score = score_against_script(ZH_SCRIPT, &report.final_text);
    let matched = match_script_with_disputed(ZH_SCRIPT, &report.final_text);
    println!(
        "[stress-quiet:{label}] raw_script_cer={:.4} digit_norm_cer/wer={:.4}/{:.4} exact_without_disputed={} disputed={}",
        cer.rate, score.norm_char_cer, score.norm_word_wer, matched.exact_without_disputed(), matched.disputed_substitutions
    );
    QuietSpeechRecallCase {
        label,
        gate_pass_final_clip: gate_pass,
        partial_completed_decodes: report.engine_stats.partial_completed,
        final_nonempty: report.final_text.chars().any(char::is_alphanumeric),
        cer,
        exact_normalized_match: exact,
        digit_norm_char_cer: score.norm_char_cer,
        digit_norm_word_wer: score.norm_word_wer,
        exact_match_without_disputed: matched.exact_without_disputed(),
        disputed_substitutions: matched.disputed_substitutions,
        stop_wall_ms: report.stop_wall_ms,
    }
}

fn compute_aggregate(
    non_speech: &[NonSpeechModelCase],
    recall: &[QuietSpeechRecallCase],
) -> StressAggregate {
    let n = non_speech.len().max(1) as f64;
    let count = |pred: &dyn Fn(&NonSpeechModelCase) -> bool| -> f64 {
        non_speech.iter().filter(|c| pred(c)).count() as f64 / n
    };
    let qr = recall.len().max(1) as f64;
    let mean_cer = if recall.is_empty() {
        0.0
    } else {
        recall.iter().map(|r| r.cer.rate).sum::<f64>() / qr
    };
    StressAggregate {
        non_speech_model_cases: non_speech.len(),
        non_speech_gate_pass_final_rate: count(&|c| c.gate_pass_final_clip),
        non_speech_partial_attempt_rate: count(&|c| c.partial_attempts > 0),
        non_speech_partial_decode_rate: count(&|c| c.partial_completed_decodes > 0),
        false_partial_session_rate: count(&|c| c.partial_nonempty_events > 0),
        committed_false_session_rate: count(&|c| c.final_nonempty),
        committed_false_alnum_chars_total: non_speech.iter().map(|c| c.final_chars).sum(),
        quiet_recall_cases: recall.len(),
        quiet_final_nonempty_recall_rate: recall.iter().filter(|r| r.final_nonempty).count() as f64
            / qr,
        quiet_exact_match_rate: recall.iter().filter(|r| r.exact_normalized_match).count() as f64
            / qr,
        quiet_mean_char_cer: mean_cer,
    }
}

fn run_realtime_named_run(
    engine: Arc<dyn VoiceEngine>,
    label: String,
    pcm: Vec<f32>,
    reference: &str,
    limit_samples: Option<usize>,
) -> NamedLiveRun {
    let onset = speech_onset_sample(&pcm);
    let report = run_live_loop(
        engine,
        pcm,
        onset,
        LiveLoopOptions {
            pace: Duration::from_millis(100),
            feed_limit_samples: limit_samples,
            wait_min_partial_decodes: 0,
            extra_wait_after_feed_ms: 0,
            max_wait_ms: 40_000,
        },
    );
    let raw_cer = char_cer(reference, &report.final_text).rate;
    let score = score_against_script(reference, &report.final_text);
    let matched = match_script_with_disputed(reference, &report.final_text);
    println!(
        "[stress-rt:{label}] raw_script_cer={raw_cer:.4} digit_norm_cer/wer={:.4}/{:.4} exact_without_disputed={} disputed={}",
        score.norm_char_cer, score.norm_word_wer, matched.exact_without_disputed(), matched.disputed_substitutions
    );
    NamedLiveRun {
        label,
        cer_vs_reference_rate: raw_cer,
        digit_norm_char_cer: score.norm_char_cer,
        digit_norm_word_wer: score.norm_word_wer,
        exact_match_without_disputed: matched.exact_without_disputed(),
        disputed_substitutions: matched.disputed_substitutions,
        report,
    }
}

pub(super) fn run_stress_baseline(
    engine: Arc<OfflineAsrEngine>,
    fixture_dir: &Path,
) -> StressBaselineReport {
    let dyn_engine: Arc<dyn VoiceEngine> = engine.clone();
    let zh = load_fixture_16k(fixture_dir, "zh.wav");
    let en = load_fixture_16k(fixture_dir, "en.wav");

    let realtime_m1_runs = vec![
        run_realtime_named_run(
            dyn_engine.clone(),
            "zh.wav real-time pace=100ms full clip immediate Stop".to_string(),
            zh.clone(),
            ZH_SCRIPT,
            None,
        ),
        run_realtime_named_run(
            dyn_engine.clone(),
            "en.wav real-time pace=100ms full clip immediate Stop".to_string(),
            en.clone(),
            super::EN_SCRIPT,
            None,
        ),
        run_realtime_named_run(
            dyn_engine.clone(),
            "zh.wav real-time immediate Stop at 2.5s audio offset".to_string(),
            zh.clone(),
            ZH_SCRIPT,
            Some(40_000),
        ),
    ];

    let mut non_speech = Vec::new();
    for (indices, label) in [
        (vec![0_usize], "click K=1 single frame in 3s"),
        (vec![0, 1], "click K=2 adjacent frames in 3s (p95 knee)"),
        (vec![0, 15], "click K=2 separated frames in 3s"),
        (vec![0, 10, 20, 29], "click K=4 spread frames in 3s"),
    ] {
        let pcm = click_train_with_floor(3, &indices, -20.0, -50.0);
        non_speech.push(run_accel_non_speech(
            dyn_engine.clone(),
            label.to_string(),
            "click-duty",
            pcm,
        ));
    }
    for (seconds, swing) in [(3_usize, 4.0_f32), (14, 4.0)] {
        let pcm = swelling_pink_noise(seconds * 16_000, -35.0, swing);
        non_speech.push(run_accel_non_speech(
            dyn_engine.clone(),
            format!("pink swell {seconds}s +/-{swing}dB at -35dB"),
            "swell",
            pcm,
        ));
    }
    let melodic = melodic_sweep(3, -35.0);
    non_speech.push(run_accel_non_speech(
        dyn_engine.clone(),
        "melodic sweep 3s at -35dB".to_string(),
        "music-like",
        melodic,
    ));

    let mut bystander_seg = en[..32_000.min(en.len())].to_vec();
    scale_to_dbfs(&mut bystander_seg, -32.0);
    let floor = pink_noise(4 * 16_000, -50.0);
    non_speech.push(run_accel_non_speech(
        dyn_engine.clone(),
        "proxy bystander 2s speech segment alone on -50dB floor".to_string(),
        "bystander-proxy-alone",
        overlay_at(&floor, &bystander_seg, 0),
    ));
    let floor_long = pink_noise(6 * 16_000, -50.0);
    non_speech.push(run_accel_non_speech(
        dyn_engine.clone(),
        "proxy bystander burst then 4s quiet tail (latch check)".to_string(),
        "bystander-proxy-tail",
        overlay_at(&floor_long, &bystander_seg, 0),
    ));
    for (label, pcm) in super::synth::room_noise_cases()
        .into_iter()
        .filter(|(l, _)| l == "pink -30dBFS 3s" || l == "white -30dBFS 3s")
    {
        non_speech.push(run_accel_non_speech(
            dyn_engine.clone(),
            label,
            "synthetic-room-noise",
            pcm,
        ));
    }

    let mut recall = Vec::new();
    for att in [-20.0_f32, -25.0] {
        recall.push(run_recall_case(
            dyn_engine.clone(),
            format!("zh clean attenuated {att}dB"),
            attenuate(&zh, -att),
        ));
    }
    let zh20 = attenuate(&zh, 20.0);
    for snr in [10.0_f32, 5.0] {
        let mixed = mix_at_snr(&zh20, &pink_noise(zh.len(), -40.0), snr);
        recall.push(run_recall_case(
            dyn_engine.clone(),
            format!("zh -20dB speech mixed pink SNR={snr}dB"),
            mixed,
        ));
    }
    let zh25 = attenuate(&zh, 25.0);
    recall.push(run_recall_case(
        dyn_engine.clone(),
        "zh -25dB speech mixed pink SNR=10dB".to_string(),
        mix_at_snr(&zh25, &pink_noise(zh.len(), -40.0), 10.0),
    ));
    let mut padded = pink_noise(32_000, -45.0);
    padded.extend_from_slice(&zh25);
    padded.extend_from_slice(&pink_noise(32_000, -45.0));
    recall.push(run_recall_case(
        dyn_engine,
        "zh -25dB padded 2s pink -45dB each side".to_string(),
        padded,
    ));

    let summary = compute_aggregate(&non_speech, &recall);
    StressBaselineReport {
        summary,
        realtime_m1_runs,
        non_speech_cases: non_speech,
        quiet_speech_recall: recall,
        click_gate_sweep: click_gate_sweep(),
        latch_curve_gate_points: latch_curve_gate_points(),
        snr_gate_sweep: snr_gate_sweep(&zh),
        swell_and_music_gate_points: swell_gate_points(),
    }
}
