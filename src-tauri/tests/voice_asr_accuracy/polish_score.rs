use serde::Serialize;

use super::metrics::{
    char_cer, compare_meaning_preservation, identifier_exact_recall, language_preserved,
    percentile_f64, word_wer, IdentifierRecall, PreservationReport,
};
use super::polish::{CaseRunJson, PolishMockCase};

#[derive(Debug, Clone, Serialize)]
pub(super) struct CaseScorecard {
    pub id: String,
    pub input: String,
    pub rpc_output: String,
    pub runner_output: String,
    pub polished_rpc: bool,
    pub reason: Option<String>,
    pub elapsed_ms: u64,
    pub runner_wall_ms: u64,
    pub asr_char_cer_rate: f64,
    pub polished_char_cer_rate: f64,
    pub polish_delta_char_cer: f64,
    pub asr_word_wer_rate: f64,
    pub polished_word_wer_rate: f64,
    pub polish_delta_word_wer: f64,
    pub identifier_before: IdentifierRecall,
    pub identifier_after_rpc: IdentifierRecall,
    pub identifier_after_committed: IdentifierRecall,
    pub preservation_rpc: PreservationReport,
    pub language_preserved: bool,
    pub runner_ran: bool,
    pub truncated_length_committed: bool,
    pub exact_raw_fallback_rpc: bool,
    pub runner_exact_raw_when_fallback: bool,
    pub request_count_direct: usize,
    pub temperature_fields_present_direct: Vec<bool>,
    pub runner_polish_calls: usize,
    pub runner_rejected: bool,
}

#[derive(Debug, Clone, Serialize)]
pub(super) struct PolishAggregate {
    pub cases_total: usize,
    pub polished_rpc_count: usize,
    pub fallback_rpc_count: usize,
    pub polished_rpc_rate: f64,
    pub exact_raw_fallback_rate_on_fallback_cases: Option<f64>,
    pub exact_raw_fallback_rate_on_runner: Option<f64>,
    pub mean_asr_char_cer: f64,
    pub mean_polished_char_cer: f64,
    pub mean_polish_delta_char_cer: f64,
    pub win_cases: usize,
    pub regression_cases: usize,
    pub noop_cases: usize,
    pub identifier_recall_before_mean: Option<f64>,
    pub identifier_recall_after_mean: Option<f64>,
    pub identifier_regressed_cases: usize,
    pub negation_preserved_rate_on_polished: f64,
    pub digit_preserved_rate_on_polished: f64,
    pub truncated_length_committed_count: usize,
    pub fallback_wasted_ms_total: u64,
    pub polished_elapsed_ms_p50: Option<f64>,
    pub polished_elapsed_ms_max: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
pub(super) struct PolishScorecardReport {
    pub aggregate: PolishAggregate,
    pub cases: Vec<CaseScorecard>,
}

pub(super) fn score_cases(cases: &[PolishMockCase], runs: &[CaseRunJson]) -> PolishScorecardReport {
    let mut rows = Vec::new();
    for (case, run) in cases.iter().zip(runs.iter()) {
        debug_assert_eq!(case.id, run.id);
        let asr_cer = char_cer(&case.reference, &case.text);
        let pol_cer = char_cer(&case.reference, &run.direct.text);
        let asr_wer = word_wer(&case.reference, &case.text);
        let pol_wer = word_wer(&case.reference, &run.direct.text);
        let identifiers = case.identifiers.clone();
        let before = identifier_exact_recall(&case.text, &identifiers);
        let after_rpc = identifier_exact_recall(&run.direct.text, &identifiers);
        let after_committed = identifier_exact_recall(&run.runner_text, &identifiers);
        let preservation_rpc = compare_meaning_preservation(&case.text, &run.direct.text);
        let fallback = !run.direct.polished;
        let exact_raw_rpc = !fallback || run.direct.text == case.text;
        let runner_should_be_raw = (fallback || !case.runner_polish_active) && run.runner_ran;
        let runner_raw_ok = !runner_should_be_raw || run.runner_text == case.text;
        rows.push(CaseScorecard {
            id: case.id.clone(),
            input: case.text.clone(),
            rpc_output: run.direct.text.clone(),
            runner_output: run.runner_text.clone(),
            polished_rpc: run.direct.polished,
            reason: run.direct.reason.clone(),
            elapsed_ms: run.direct.elapsed_ms,
            runner_wall_ms: run.runner_wall_ms,
            asr_char_cer_rate: asr_cer.rate,
            polished_char_cer_rate: pol_cer.rate,
            polish_delta_char_cer: pol_cer.rate - asr_cer.rate,
            asr_word_wer_rate: asr_wer.rate,
            polished_word_wer_rate: pol_wer.rate,
            polish_delta_word_wer: pol_wer.rate - asr_wer.rate,
            identifier_before: before,
            identifier_after_rpc: after_rpc,
            identifier_after_committed: after_committed,
            preservation_rpc,
            language_preserved: language_preserved(&case.reference, &run.direct.text),
            runner_ran: run.runner_ran,
            truncated_length_committed: run.direct.polished
                && run
                    .direct_exec
                    .served_finish_reasons
                    .iter()
                    .any(|r| r.as_deref() == Some("length")),
            exact_raw_fallback_rpc: exact_raw_rpc,
            runner_exact_raw_when_fallback: runner_raw_ok,
            request_count_direct: run.direct_exec.request_count,
            temperature_fields_present_direct: run.direct_exec.temperature_fields_present.clone(),
            runner_polish_calls: run.runner_polish_calls,
            runner_rejected: run.runner_rejected,
        });
    }
    PolishScorecardReport {
        aggregate: aggregate_rows(&rows),
        cases: rows,
    }
}

fn aggregate_rows(rows: &[CaseScorecard]) -> PolishAggregate {
    let n = rows.len().max(1) as f64;
    let mean = |f: &dyn Fn(&CaseScorecard) -> f64| -> f64 {
        if rows.is_empty() {
            0.0
        } else {
            rows.iter().map(f).sum::<f64>() / n
        }
    };
    let fallbacks: Vec<&CaseScorecard> = rows.iter().filter(|r| !r.polished_rpc).collect();
    let polished_rows: Vec<&CaseScorecard> = rows.iter().filter(|r| r.polished_rpc).collect();
    let fb_n = fallbacks.len().max(1) as f64;
    let p_n = polished_rows.len().max(1) as f64;
    let fallback_exact_rpc = (!fallbacks.is_empty()).then(|| {
        fallbacks
            .iter()
            .filter(|r| r.exact_raw_fallback_rpc)
            .count() as f64
            / fb_n
    });
    let runner_fallbacks: Vec<&CaseScorecard> = rows
        .iter()
        .filter(|r| !r.polished_rpc && r.runner_ran)
        .collect();
    let runner_fb_n = runner_fallbacks.len().max(1) as f64;
    let fallback_exact_runner = (!runner_fallbacks.is_empty()).then(|| {
        runner_fallbacks
            .iter()
            .filter(|r| r.runner_exact_raw_when_fallback)
            .count() as f64
            / runner_fb_n
    });
    let polished_times: Vec<u64> = polished_rows.iter().map(|r| r.elapsed_ms).collect();
    let fallback_wasted_ms_total: u64 = fallbacks.iter().map(|r| r.elapsed_ms).sum();
    let id_rows: Vec<&CaseScorecard> = rows
        .iter()
        .filter(|r| r.identifier_before.total > 0)
        .collect();
    let id_n = id_rows.len().max(1) as f64;
    PolishAggregate {
        cases_total: rows.len(),
        polished_rpc_count: polished_rows.len(),
        fallback_rpc_count: fallbacks.len(),
        polished_rpc_rate: polished_rows.len() as f64 / n,
        exact_raw_fallback_rate_on_fallback_cases: fallback_exact_rpc,
        exact_raw_fallback_rate_on_runner: fallback_exact_runner,
        mean_asr_char_cer: mean(&|r| r.asr_char_cer_rate),
        mean_polished_char_cer: mean(&|r| r.polished_char_cer_rate),
        mean_polish_delta_char_cer: mean(&|r| r.polish_delta_char_cer),
        win_cases: rows
            .iter()
            .filter(|r| r.polish_delta_char_cer < -1e-9)
            .count(),
        regression_cases: rows
            .iter()
            .filter(|r| r.polish_delta_char_cer > 1e-9)
            .count(),
        noop_cases: rows
            .iter()
            .filter(|r| r.polish_delta_char_cer.abs() <= 1e-9)
            .count(),
        identifier_recall_before_mean: (!id_rows.is_empty()).then(|| {
            id_rows
                .iter()
                .map(|r| r.identifier_before.rate)
                .sum::<f64>()
                / id_n
        }),
        identifier_recall_after_mean: (!id_rows.is_empty()).then(|| {
            id_rows
                .iter()
                .map(|r| r.identifier_after_rpc.rate)
                .sum::<f64>()
                / id_n
        }),
        identifier_regressed_cases: id_rows
            .iter()
            .filter(|r| r.identifier_after_rpc.rate < r.identifier_before.rate)
            .count(),
        negation_preserved_rate_on_polished: polished_rows
            .iter()
            .filter(|r| r.preservation_rpc.negations_equal)
            .count() as f64
            / p_n,
        digit_preserved_rate_on_polished: polished_rows
            .iter()
            .filter(|r| r.preservation_rpc.digit_runs_equal)
            .count() as f64
            / p_n,
        truncated_length_committed_count: rows
            .iter()
            .filter(|r| r.truncated_length_committed)
            .count(),
        fallback_wasted_ms_total,
        polished_elapsed_ms_p50: percentile_f64(&polished_times, 0.5),
        polished_elapsed_ms_max: polished_times.iter().max().map(|&v| v as f64),
    }
}
