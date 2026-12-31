//! Polish contract probes and explicit loopback assertions (#36): faithful roundtrips accept
//! verbatim (0 CER vs declared target); expected guard rejections require `guard_rejected` and
//! exact-raw preservation (RPC and runner), with declared digit-relation classifications checked
//! strictly (never downgraded).

use serde::Serialize;

use crate::polish::{run_loopback_harness, sse_response, PolishMockCase, PolishScorecardReport};

use super::digit_relation::{classify_digit_relation, DigitRelation, DigitRelationReport};
use super::ideal_builder::{assert_faithful_builder_invariants, faithful_ideal_from_raw};

/// Numeric-representation delta of ASR output against reference scripts is reported as a
/// model-side metric (no ITN on #17's model) and stays separate from polish correctness.
pub(in crate::opt_in_baseline) const NUMERIC_METRICS_SCOPE_NOTE: &str =
    "reference scores measure asr numeric representation (no-ITN model) vs reference scripts; distinct from polish correctness";
/// Reference basis per contract probe: faithful/scripted target for expected accepts; raw input
/// for expected guard rejections (measures exact-raw fallback integrity).
pub(in crate::opt_in_baseline) const POLISH_CONTRACT_SCORE_BASIS: &str =
    "accept probes scored vs faithful or declared scripted target; reject probes scored vs raw input (fallback integrity)";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(in crate::opt_in_baseline) enum ProbeExpectation {
    AcceptSameDigitRuns,
    AcceptSelfRepairSubset,
    RejectSpokenToDigitFormatOnly,
    RejectSplitOrMergedRun,
    RejectInflatedRuns,
    RejectInventedOrAltered,
    RejectUnclassifiable,
}

impl ProbeExpectation {
    pub(in crate::opt_in_baseline) fn expects_accept(self) -> bool {
        matches!(
            self,
            Self::AcceptSameDigitRuns | Self::AcceptSelfRepairSubset
        )
    }

    pub(super) fn expected_relation(self) -> DigitRelation {
        match self {
            Self::AcceptSameDigitRuns => DigitRelation::SameDigitRuns,
            Self::AcceptSelfRepairSubset => DigitRelation::RunsProperSubsetOfRaw,
            Self::RejectSpokenToDigitFormatOnly => DigitRelation::SpokenToDigitFormatOnly,
            Self::RejectSplitOrMergedRun => DigitRelation::SplitOrMergedRun,
            Self::RejectInflatedRuns => DigitRelation::InflatedDigitRuns,
            Self::RejectInventedOrAltered => DigitRelation::InventedOrAlteredDigits,
            Self::RejectUnclassifiable => DigitRelation::Unclassifiable,
        }
    }
}

#[derive(Debug, Clone)]
pub(in crate::opt_in_baseline) struct PolishContractProbe {
    pub(in crate::opt_in_baseline) id: String,
    pub(in crate::opt_in_baseline) raw: String,
    pub(in crate::opt_in_baseline) reply: String,
    pub(in crate::opt_in_baseline) expect: ProbeExpectation,
    pub(in crate::opt_in_baseline) identifiers: Vec<String>,
    pub(in crate::opt_in_baseline) faithful_applied: Vec<&'static str>,
    pub(in crate::opt_in_baseline) reference_script: Option<String>,
}

pub(in crate::opt_in_baseline) const SCORE_BASIS_ACCEPT: &str =
    "faithful_or_declared_scripted_target";
pub(in crate::opt_in_baseline) const SCORE_BASIS_REJECT: &str = "raw_input_fallback_integrity";

/// Reference-script comparison metadata for one decoded clip (model-side numeric representation).
#[derive(Debug, Clone, Serialize)]
pub(in crate::opt_in_baseline) struct NumericRepresentationCheck {
    pub(in crate::opt_in_baseline) relation_vs_reference_script: DigitRelation,
    pub(in crate::opt_in_baseline) format_only_numeric_gap_vs_reference_script: bool,
    pub(in crate::opt_in_baseline) detail_vs_reference_script: String,
}

pub(in crate::opt_in_baseline) fn check_numeric_representation(
    raw: &str,
    reference_script: &str,
) -> NumericRepresentationCheck {
    let report = classify_digit_relation(reference_script, raw);
    NumericRepresentationCheck {
        relation_vs_reference_script: report.relation,
        format_only_numeric_gap_vs_reference_script: report.relation
            == DigitRelation::SpokenToDigitFormatOnly,
        detail_vs_reference_script: report.detail,
    }
}

/// Per-clip probes: faithful roundtrip (from builder), reference-script spoken->digit reply
/// (explicitly expected format-only guard rejection), and an invented-digit reply (rejected).
pub(in crate::opt_in_baseline) fn contract_probes_from_clip(
    name: &str,
    raw: &str,
    reference_script: &str,
) -> Vec<PolishContractProbe> {
    let faithful = faithful_ideal_from_raw(raw);
    assert_faithful_builder_invariants(raw, &faithful);
    vec![
        PolishContractProbe {
            id: format!("faithful_accept:{name}"),
            raw: raw.to_string(),
            reply: faithful.text.clone(),
            expect: ProbeExpectation::AcceptSameDigitRuns,
            identifiers: Vec::new(),
            faithful_applied: faithful.applied,
            reference_script: Some(reference_script.to_string()),
        },
        PolishContractProbe {
            id: format!("spoken_to_digit_reject:{name}"),
            raw: raw.to_string(),
            reply: reference_script.to_string(),
            expect: ProbeExpectation::RejectSpokenToDigitFormatOnly,
            identifiers: Vec::new(),
            faithful_applied: Vec::new(),
            reference_script: Some(reference_script.to_string()),
        },
        PolishContractProbe {
            id: format!("invented_digit_reject:{name}"),
            raw: raw.to_string(),
            reply: format!("{} 74291", raw.trim_end()),
            expect: ProbeExpectation::RejectInventedOrAltered,
            identifiers: Vec::new(),
            faithful_applied: Vec::new(),
            reference_script: None,
        },
    ]
}

/// Constructed, model-independent contract probes (usable hermetically; zero ASR loads).
pub(in crate::opt_in_baseline) fn model_free_contract_probes() -> Vec<PolishContractProbe> {
    let scripted = |id: &str, raw: &str, reply: &str, expect: ProbeExpectation, ids: &[&str]| {
        PolishContractProbe {
            id: id.to_string(),
            raw: raw.to_string(),
            reply: reply.to_string(),
            expect,
            identifiers: ids.iter().map(|s| (*s).to_string()).collect(),
            faithful_applied: Vec::new(),
            reference_script: None,
        }
    };
    let from_builder = |id: &str, raw: &str, expect: ProbeExpectation| {
        let t = faithful_ideal_from_raw(raw);
        assert_faithful_builder_invariants(raw, &t);
        PolishContractProbe {
            id: id.to_string(),
            raw: raw.to_string(),
            reply: t.text,
            expect,
            identifiers: Vec::new(),
            faithful_applied: t.applied,
            reference_script: None,
        }
    };
    vec![
        from_builder(
            "contract_faithful_builder_spoken_zh_accept",
            "嗯。开饭时间早上九点至下午五点",
            ProbeExpectation::AcceptSameDigitRuns,
        ),
        scripted(
            "contract_scripted_spoken_zh_period_accept",
            "嗯开饭时间早上九点至下午五点",
            "开饭时间早上九点至下午五点。",
            ProbeExpectation::AcceptSameDigitRuns,
            &[],
        ),
        scripted(
            "contract_scripted_digit_spacing_period_accept",
            "嗯早上9点开会",
            "早上 9 点开会。",
            ProbeExpectation::AcceptSameDigitRuns,
            &[],
        ),
        from_builder(
            "contract_faithful_builder_opener_digit_accept",
            "嗯，我想说一下，早上9点开会，记得带电脑",
            ProbeExpectation::AcceptSameDigitRuns,
        ),
        scripted(
            "contract_scripted_self_repair_digit_drop_accept",
            "嗯那个把重试次数改成 3 次，不对，是 5 次，别动 database 配置",
            "把重试次数改成 5 次，别动 database 配置。",
            ProbeExpectation::AcceptSelfRepairSubset,
            &["database"],
        ),
        scripted(
            "contract_en_spoken_faithful_accept",
            "um, the tribal chieftain called for the boy and presented him with fifty pieces of gold",
            "The tribal chieftain called for the boy and presented him with fifty pieces of gold.",
            ProbeExpectation::AcceptSameDigitRuns,
            &[],
        ),
        scripted(
            "contract_spoken_to_digit_format_only_reject",
            "开饭时间早上九点至下午五点，共 fifty 份",
            "开饭时间早上 9 点至下午 5 点，共 50 份。",
            ProbeExpectation::RejectSpokenToDigitFormatOnly,
            &[],
        ),
        scripted(
            "contract_spoken_digit_words_code_format_only_reject",
            "会议号 five seven two zero eight one four three 请记清楚",
            "会议号 57208143，请记清楚。",
            ProbeExpectation::RejectSpokenToDigitFormatOnly,
            &[],
        ),
        scripted(
            "contract_split_digit_run_reject",
            "发布版本2024",
            "发布版本 20 24",
            ProbeExpectation::RejectSplitOrMergedRun,
            &[],
        ),
        scripted(
            "contract_merge_digit_runs_reject",
            "版本 20 24 已经确认发布",
            "版本2024已经确认发布",
            ProbeExpectation::RejectSplitOrMergedRun,
            &[],
        ),
        scripted(
            "contract_inflated_digit_run_reject",
            "要 5 个苹果请确认一下",
            "要 5 个 5 个苹果请确认一下",
            ProbeExpectation::RejectInflatedRuns,
            &[],
        ),
        scripted(
            "contract_altered_version_digit_reject",
            "把版本升到 v2 请确认一下",
            "把版本升到 v3 请确认一下",
            ProbeExpectation::RejectInventedOrAltered,
            &[],
        ),
        scripted(
            "contract_invented_digit_zh_reject",
            "把重试改成几次",
            "把重试改成 3 次",
            ProbeExpectation::RejectInventedOrAltered,
            &[],
        ),
        scripted(
            "contract_compound_numeral_rewrite_unclassifiable_reject",
            "截止日期是十一月三十日晚上十一点半",
            "截止日期是 11 月 30 日晚上 11 点半",
            ProbeExpectation::RejectUnclassifiable,
            &[],
        ),
    ]
}

#[derive(Debug, Clone, Serialize)]
pub(in crate::opt_in_baseline) struct ProbeOutcome {
    pub(in crate::opt_in_baseline) id: String,
    pub(in crate::opt_in_baseline) expected_relation: DigitRelation,
    pub(in crate::opt_in_baseline) observed_relation: DigitRelation,
    pub(in crate::opt_in_baseline) guard_allows_by_classifier: bool,
    pub(in crate::opt_in_baseline) faithful_applied: Vec<&'static str>,
    pub(in crate::opt_in_baseline) polished_rpc: bool,
    pub(in crate::opt_in_baseline) reason: Option<String>,
    pub(in crate::opt_in_baseline) output_runs_absent_from_raw: Vec<String>,
    pub(in crate::opt_in_baseline) exact_raw_kept_on_reject: bool,
    pub(in crate::opt_in_baseline) runner_exact_raw_kept_on_reject: bool,
    pub(in crate::opt_in_baseline) score_reference_basis: &'static str,
    pub(in crate::opt_in_baseline) format_only_numeric_gap_vs_script: Option<bool>,
    pub(in crate::opt_in_baseline) detail: String,
}

pub(in crate::opt_in_baseline) struct ContractLoopbackResult {
    pub(in crate::opt_in_baseline) scorecard: PolishScorecardReport,
    pub(in crate::opt_in_baseline) outcomes: Vec<ProbeOutcome>,
    pub(in crate::opt_in_baseline) stderr_fallback_lines: usize,
}

/// Runs probes through the loopback mock path and asserts every declared expectation loudly.
/// Declared digit-relation classifications and permissions are asserted before spawning Node.
/// Returns `None` only when Node (>=22.7) is unavailable (caller prints a neutral SKIP line).
pub(in crate::opt_in_baseline) fn run_and_assert_contract_probes(
    probes: &[PolishContractProbe],
) -> Option<ContractLoopbackResult> {
    let cases: Vec<PolishMockCase> = probes
        .iter()
        .map(|p| PolishMockCase {
            id: p.id.clone(),
            text: p.raw.clone(),
            reference: if p.expect.expects_accept() {
                p.reply.clone()
            } else {
                p.raw.clone()
            },
            identifiers: p.identifiers.clone(),
            polish_enabled: true,
            runner_polish_active: true,
            run_runner: true,
            responses: vec![sse_response(&p.reply, 0, 2, "stop")],
        })
        .collect();
    // Classify and check declared expectations before spawning Node so classification mismatches
    // fail identically (and immediately) regardless of Node availability.
    let relations: Vec<DigitRelationReport> = probes
        .iter()
        .map(|probe| {
            let rel = classify_digit_relation(&probe.reply, &probe.raw);
            assert_eq!(
                rel.relation,
                probe.expect.expected_relation(),
                "{}: digit-relation classification mismatch ({}); reply={:?} raw={:?}",
                probe.id,
                rel.detail,
                probe.reply,
                probe.raw
            );
            assert_eq!(
                rel.guard_allows,
                probe.expect.expects_accept(),
                "{}: classifier/guard-permission mismatch ({})",
                probe.id,
                rel.detail
            );
            rel
        })
        .collect();
    let result = run_loopback_harness(&cases)?;
    let mut outcomes = Vec::with_capacity(probes.len());
    for ((probe, row), rel) in probes
        .iter()
        .zip(result.scorecard.cases.iter())
        .zip(relations)
    {
        assert_eq!(row.id, probe.id);
        assert!(!row.runner_rejected, "{}: runner rejected", probe.id);
        assert!(row.runner_ran, "{}: runner must run", probe.id);
        assert_eq!(
            row.polished_rpc,
            probe.expect.expects_accept(),
            "{}: loopback polish acceptance diverged from expectation (reason={:?})",
            probe.id,
            row.reason
        );
        let (exact_raw, runner_raw) = if probe.expect.expects_accept() {
            assert_eq!(row.reason, None, "{}: unexpected fallback reason", probe.id);
            assert_eq!(
                row.rpc_output, probe.reply,
                "{}: accepted output must equal declared target verbatim",
                probe.id
            );
            assert_eq!(
                row.runner_output, probe.reply,
                "{}: runner output must equal accepted target verbatim",
                probe.id
            );
            assert!(
                row.polished_char_cer_rate < 1e-9,
                "{}: faithful/declared target CER must be 0",
                probe.id
            );
            (false, false)
        } else {
            assert_eq!(
                row.reason.as_deref(),
                Some("guard_rejected"),
                "{}: expected guard_rejected fallback (got {:?})",
                probe.id,
                row.reason
            );
            assert_eq!(
                row.rpc_output, probe.raw,
                "{}: rejected reply must fall back to exact raw",
                probe.id
            );
            assert_eq!(
                row.runner_output, probe.raw,
                "{}: runner must keep exact raw on guard rejection",
                probe.id
            );
            assert!(
                row.exact_raw_fallback_rpc && row.runner_exact_raw_when_fallback,
                "{}: fallback integrity flags failed",
                probe.id
            );
            assert!(
                row.polished_char_cer_rate < 1e-9,
                "{}: fallback output must match raw input (CER vs raw must be 0)",
                probe.id
            );
            (true, true)
        };
        let format_only_gap = probe.reference_script.as_deref().map(|script| {
            classify_digit_relation(script, &probe.raw).relation
                == DigitRelation::SpokenToDigitFormatOnly
        });
        outcomes.push(ProbeOutcome {
            id: probe.id.clone(),
            expected_relation: probe.expect.expected_relation(),
            observed_relation: rel.relation,
            guard_allows_by_classifier: rel.guard_allows,
            faithful_applied: probe.faithful_applied.clone(),
            polished_rpc: row.polished_rpc,
            reason: row.reason.clone(),
            output_runs_absent_from_raw: rel.output_runs_absent_from_raw,
            exact_raw_kept_on_reject: exact_raw,
            runner_exact_raw_kept_on_reject: runner_raw,
            score_reference_basis: if probe.expect.expects_accept() {
                SCORE_BASIS_ACCEPT
            } else {
                SCORE_BASIS_REJECT
            },
            format_only_numeric_gap_vs_script: format_only_gap,
            detail: rel.detail,
        });
    }
    let scored_mean: f64 = result
        .scorecard
        .cases
        .iter()
        .map(|c| c.polished_char_cer_rate)
        .sum::<f64>()
        / result.scorecard.cases.len().max(1) as f64;
    assert!(
        scored_mean < 1e-9,
        "mean scored CER across faithful/declared targets and raw-fallback probes must be 0 (got {scored_mean:.6})"
    );
    let expected_accepts = probes.iter().filter(|p| p.expect.expects_accept()).count();
    assert_eq!(
        result.scorecard.aggregate.polished_rpc_count, expected_accepts,
        "accepted-probe count mismatch"
    );
    assert_eq!(
        result.scorecard.aggregate.fallback_rpc_count,
        probes.len() - expected_accepts,
        "fallback-probe count mismatch"
    );
    let stderr_fallback_lines = result.stderr_text.lines().count();
    Some(ContractLoopbackResult {
        scorecard: result.scorecard,
        outcomes,
        stderr_fallback_lines,
    })
}
