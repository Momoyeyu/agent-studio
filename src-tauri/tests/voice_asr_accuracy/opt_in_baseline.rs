use std::sync::Arc;

use agent_studio_lib::voice::{OfflineAsrEngine, VoiceEngine};
use serde::Serialize;

use super::metrics::{char_cer, mixed_cer, word_wer};
use super::polish::{run_loopback_harness, PolishScorecardReport};
use super::script_scoring::{match_script_with_disputed, score_against_script};
use super::stress::{run_stress_baseline, StressBaselineReport};
use super::{load_reference_clips, resolve_harness_env};

mod faithful_polish;

use self::faithful_polish::{
    check_numeric_representation, contract_probes_from_clip, model_free_contract_probes,
    run_and_assert_contract_probes, NumericRepresentationCheck, ProbeOutcome,
    NUMERIC_METRICS_SCOPE_NOTE, POLISH_CONTRACT_SCORE_BASIS,
};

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
    numeric_representation: NumericRepresentationCheck,
}

#[derive(Debug, Serialize)]
struct OptInBaselineReport {
    commit_label: String,
    stress_and_m1: StressBaselineReport,
    reference_asr_scores: Vec<ReferenceAsrScore>,
    numeric_metrics_scope_note: &'static str,
    polish_contract_score_basis: &'static str,
    polish_contract_outcomes: Vec<ProbeOutcome>,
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
    let engine = Arc::new(OfflineAsrEngine::default());
    engine.prewarm(&config);

    let stress_report = run_stress_baseline(Arc::clone(&engine), &fixture_dir);
    for run in &stress_report.realtime_m1_runs {
        assert_eq!(run.report.stop_error, None);
    }

    let clips = load_reference_clips(&fixture_dir);
    let mut reference_asr_scores = Vec::new();
    let mut polish_probes = Vec::new();
    for (name, samples, expected) in clips.iter().take(3) {
        let text = engine
            .transcribe(&config, samples)
            .expect("transcribe reference clip");
        let score = score_against_script(expected, &text);
        let matched = match_script_with_disputed(expected, &text);
        let numeric = check_numeric_representation(&text, expected);
        println!(
            "[numeric-representation:{name}] model_vs_script raw_cer/wer={:.4}/{:.4} digit_norm_cer/wer/tok={:.4}/{:.4}/{:.4} exact_without_disputed={} disputed={} relation_vs_script={:?} format_only_gap={} detail={}",
            score.raw_char_cer, score.raw_word_wer, score.norm_char_cer, score.norm_word_wer,
            score.norm_token_cer, matched.exact_without_disputed(), matched.disputed_substitutions,
            numeric.relation_vs_reference_script, numeric.format_only_numeric_gap_vs_reference_script,
            numeric.detail_vs_reference_script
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
            numeric_representation: numeric,
        });

        polish_probes.extend(contract_probes_from_clip(name, &text, expected));
    }
    polish_probes.extend(model_free_contract_probes());

    let polish_contract = run_and_assert_contract_probes(&polish_probes)
        .expect("loopback polish harness must run (node >=22.7 required for opt-in baseline)");
    for outcome in &polish_contract.outcomes {
        println!(
            "[polish-contract:{}] expected={:?} observed={:?} guard_allows={} polished={} reason={:?} raw_kept={} runner_raw_kept={} absent_runs={:?} applied={:?} format_only_gap_vs_script={:?} basis={} detail={}",
            outcome.id,
            outcome.expected_relation,
            outcome.observed_relation,
            outcome.guard_allows_by_classifier,
            outcome.polished_rpc,
            outcome.reason,
            outcome.exact_raw_kept_on_reject,
            outcome.runner_exact_raw_kept_on_reject,
            outcome.output_runs_absent_from_raw,
            outcome.faithful_applied,
            outcome.format_only_numeric_gap_vs_script,
            outcome.score_reference_basis,
            outcome.detail
        );
    }
    println!(
        "[polish-contract-summary] cases={} accepted={} fallback={} mean_scored_cer={:.4} basis={} scope={}",
        polish_contract.scorecard.aggregate.cases_total,
        polish_contract.scorecard.aggregate.polished_rpc_count,
        polish_contract.scorecard.aggregate.fallback_rpc_count,
        polish_contract.scorecard.aggregate.mean_polished_char_cer,
        POLISH_CONTRACT_SCORE_BASIS,
        NUMERIC_METRICS_SCOPE_NOTE
    );

    let stderr_fallback_lines = polish_contract.stderr_fallback_lines;

    let mock_loopback = run_loopback_harness(&super::polish_tests::default_loopback_cases())
        .expect("mock loopback polish harness must run");
    let report = OptInBaselineReport {
        commit_label: commit_label(),
        stress_and_m1: stress_report,
        reference_asr_scores,
        numeric_metrics_scope_note: NUMERIC_METRICS_SCOPE_NOTE,
        polish_contract_score_basis: POLISH_CONTRACT_SCORE_BASIS,
        polish_contract_outcomes: polish_contract.outcomes,
        polish_loopback_scorecard: polish_contract.scorecard,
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
