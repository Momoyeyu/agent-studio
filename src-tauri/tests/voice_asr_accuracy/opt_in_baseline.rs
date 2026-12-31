use std::sync::Arc;

use agent_studio_lib::voice::{SenseVoiceEngine, VoiceEngine};
use serde::Serialize;

use super::metrics::{char_cer, mixed_cer, word_wer};
use super::polish::{run_loopback_harness, sse_response, PolishScorecardReport};
use super::script_scoring::{match_script_with_disputed, score_against_script};
use super::stress::{run_stress_baseline, StressBaselineReport};
use super::{load_reference_clips, resolve_harness_env};

#[derive(Debug, Serialize)]
struct ReferenceAsrScore {
    name: String,
    reference: String,
    asr_text: String,
    char_cer_rate: f64,
    word_wer_rate: f64,
    mixed_cer_rate: f64,
    exact_normalized_match: bool,
    digit_norm_char_cer_rate: f64,
    digit_norm_word_wer_rate: f64,
    digit_norm_token_cer_rate: f64,
    exact_match_without_disputed: bool,
    disputed_substitutions: usize,
    accepted_except_one_disputed: bool,
}

#[derive(Debug, Serialize)]
struct OptInBaselineReport {
    commit_label: String,
    stress_and_m1: StressBaselineReport,
    reference_asr_scores: Vec<ReferenceAsrScore>,
    polish_loopback_scorecard: PolishScorecardReport,
    mock_polish_scorecard: PolishScorecardReport,
    polish_loopback_stderr_fallback_lines: usize,
}

fn commit_label() -> String {
    std::env::var("AGENT_STUDIO_D7_COMMIT_LABEL")
        .ok()
        .map(|s| {
            s.chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '.' || *c == '_' || *c == '-')
                .collect::<String>()
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "current".to_string())
}

fn write_report_if_requested(report: &OptInBaselineReport) {
    if let Some(dir) = std::env::var_os("AGENT_STUDIO_D7_REPORT_DIR").filter(|v| !v.is_empty()) {
        let dir = std::path::PathBuf::from(dir);
        std::fs::create_dir_all(&dir).expect("create AGENT_STUDIO_D7_REPORT_DIR");
        let json = serde_json::to_vec_pretty(report).expect("serialize baseline report");
        let path = dir.join(format!("d7-baseline-{}.json", report.commit_label));
        std::fs::write(path, json).expect("write baseline json");
    }
}

#[test]
fn opt_in_baseline_metrics_and_loopback_polish_scorecard() {
    let Some((config, fixture_dir)) = resolve_harness_env() else {
        eprintln!("SKIP D7 opt-in baseline: set AGENT_STUDIO_VOICE_MODEL_DIR and AGENT_STUDIO_VOICE_FIXTURE_DIR");
        return;
    };
    let engine = Arc::new(SenseVoiceEngine::default());
    engine.prewarm(&config);

    let stress_report = run_stress_baseline(Arc::clone(&engine), &fixture_dir);
    for run in &stress_report.realtime_m1_runs {
        assert_eq!(run.report.stop_error, None);
    }

    let clips = load_reference_clips(&fixture_dir);
    let mut reference_asr_scores = Vec::new();
    let mut polish_cases = Vec::new();
    for (name, samples, expected) in clips.iter().take(3) {
        let text = engine
            .transcribe(&config, samples)
            .expect("transcribe reference clip");
        let score = score_against_script(expected, &text);
        let matched = match_script_with_disputed(expected, &text);
        println!(
            "[opt-in-baseline:{name}] raw_script_cer/wer={:.4}/{:.4} digit_norm_cer/wer/tok={:.4}/{:.4}/{:.4} exact_without_disputed={} disputed={}",
            score.raw_char_cer, score.raw_word_wer, score.norm_char_cer, score.norm_word_wer,
            score.norm_token_cer, matched.exact_without_disputed(), matched.disputed_substitutions
        );
        reference_asr_scores.push(ReferenceAsrScore {
            name: name.clone(),
            reference: expected.to_string(),
            asr_text: text.clone(),
            char_cer_rate: char_cer(expected, &text).rate,
            word_wer_rate: word_wer(expected, &text).rate,
            mixed_cer_rate: mixed_cer(expected, &text).rate,
            exact_normalized_match: super::normalize_for_compare(&text)
                == super::normalize_for_compare(expected),
            digit_norm_char_cer_rate: score.norm_char_cer,
            digit_norm_word_wer_rate: score.norm_word_wer,
            digit_norm_token_cer_rate: score.norm_token_cer,
            exact_match_without_disputed: matched.exact_without_disputed(),
            disputed_substitutions: matched.disputed_substitutions,
            accepted_except_one_disputed: matched.accepted(1),
        });

        let ideal = sse_response(expected, 0, 2, "stop");
        polish_cases.push(super::polish::PolishMockCase {
            id: format!("real_asr_{name}_ideal_polish"),
            text: text.clone(),
            reference: expected.to_string(),
            identifiers: Vec::new(),
            polish_enabled: true,
            runner_polish_active: true,
            run_runner: true,
            responses: vec![ideal],
        });
    }

    let loopback = run_loopback_harness(&polish_cases)
        .expect("loopback polish harness must run (node >=22.7 required for opt-in baseline)");
    let polished_mean_cer: f64 = loopback
        .scorecard
        .cases
        .iter()
        .map(|c| c.polished_char_cer_rate)
        .sum::<f64>()
        / loopback.scorecard.cases.len().max(1) as f64;
    assert!(
        polished_mean_cer < 1e-9,
        "ideal scripted polish against reference should have 0 CER"
    );

    let stderr_fallback_lines = loopback.stderr_text.lines().count();

    let mock_loopback = run_loopback_harness(&super::polish_tests::default_loopback_cases())
        .expect("mock loopback polish harness must run");
    let report = OptInBaselineReport {
        commit_label: commit_label(),
        stress_and_m1: stress_report,
        reference_asr_scores,
        polish_loopback_scorecard: loopback.scorecard,
        mock_polish_scorecard: mock_loopback.scorecard,
        polish_loopback_stderr_fallback_lines: stderr_fallback_lines,
    };
    write_report_if_requested(&report);

    assert_eq!(report.reference_asr_scores.len(), 3);
    assert!(!report.stress_and_m1.realtime_m1_runs.is_empty());
    for run in &report.stress_and_m1.realtime_m1_runs {
        assert_eq!(run.report.stale_recording_events_after_terminal, 0);
        assert!(!run.report.wait_deadline_hit);
    }
    assert_eq!(report.stress_and_m1.summary.quiet_recall_cases, 6);
    assert!(report.stress_and_m1.summary.non_speech_model_cases >= 10);
}
