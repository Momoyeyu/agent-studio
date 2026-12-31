use super::contract::*;
use super::digit_relation::*;
use super::ideal_builder::*;

#[test]
fn faithful_builder_keeps_spoken_numerals_and_digit_runs_while_tidying_conservatively() {
    let cases = [
        (
            "嗯。开饭时间早上九点至下午五点",
            "开饭时间早上九点至下午五点",
        ),
        ("。开放时间早上九点至下午五点", "开放时间早上九点至下午五点"),
        (
            "嗯，我想说一下，早上9点开会，记得带电脑",
            "早上 9 点开会，记得带电脑",
        ),
        ("um, the quick fox jumps", "The quick fox jumps"),
        ("帮我跑harness测试，下步。", "帮我跑 harness 测试，下步。"),
        ("版本2024， 下步", "版本 2024，下步"),
        ("早上9点开会", "早上 9 点开会"),
        ("开饭时间早上九点至下午五点", "开饭时间早上九点至下午五点"),
        ("会议号是三六五七八二一四", "会议号是三六五七八二一四"),
        ("我想说明天开会", "我想说明天开会"),
        ("let's fix the login bug", "let's fix the login bug"),
        ("把重试改成几次", "把重试改成几次"),
        ("晚上十一点半开会", "晚上十一点半开会"),
        ("开会，，，不对", "开会，不对"),
        ("确认版本 20 24", "确认版本 20 24"),
        ("   使用 src/main.rs 处理   ", "使用 src/main.rs 处理"),
    ];
    for (raw, expected) in cases {
        let t = faithful_ideal_from_raw(raw);
        assert_faithful_builder_invariants(raw, &t);
        assert_eq!(t.text, expected, "{raw:?} (applied={:?})", t.applied);
    }
    let noop = faithful_ideal_from_raw("开饭时间早上九点至下午五点");
    assert!(noop.applied.is_empty());
    let cap = faithful_ideal_from_raw("deploy src/main.rs 现在");
    assert_eq!(cap.text, "Deploy src/main.rs 现在");
    assert!(cap.applied.contains(&"capitalize_initial_prose"));
}

#[test]
fn classifier_labels_every_relation_explicitly_and_conservatively() {
    let check = |reply: &str, raw: &str, expected: DigitRelation, allows: bool| {
        let r = classify_digit_relation(reply, raw);
        assert_eq!(
            r.relation, expected,
            "{reply:?} <- {raw:?}: {} (absent={:?})",
            r.detail, r.output_runs_absent_from_raw
        );
        assert_eq!(r.guard_allows, allows, "{:?}: {}", r.relation, r.detail);
    };
    let zh_raw = "开饭时间早上九点至下午五点";
    let zh_script = "开饭时间早上9点至下午5点。";
    let en_raw =
        "The tribal chieftain called for the boy, and presented him with fifty pieces of gold.";
    let en_script =
        "The tribal chieftain called for the boy and presented him with 50 pieces of gold.";
    check(zh_raw, zh_raw, DigitRelation::SameDigitRuns, true);
    check(
        "早上 9 点开会。",
        "早上9点开会",
        DigitRelation::SameDigitRuns,
        true,
    );
    check(
        "把重试次数改成 5 次，别动 database 配置。",
        "把重试次数改成 3 次，不对，是 5 次，别动 database 配置",
        DigitRelation::RunsProperSubsetOfRaw,
        true,
    );
    check(
        "先是 5 个再 3 个",
        "先是 3 个再 5 个",
        DigitRelation::RunsReordered,
        true,
    );
    check(
        "要五十个",
        "要 50 个",
        DigitRelation::AllDigitRunsDropped,
        true,
    );
    check(
        zh_script,
        zh_raw,
        DigitRelation::SpokenToDigitFormatOnly,
        false,
    );
    check(
        en_script,
        en_raw,
        DigitRelation::SpokenToDigitFormatOnly,
        false,
    );
    check(
        &format!("{zh_script} {en_script}"),
        &format!("{zh_raw} {en_raw}"),
        DigitRelation::SpokenToDigitFormatOnly,
        false,
    );
    check(
        "会议号 36578214，请记清楚。",
        "会议号三六五七八二一四请记清楚",
        DigitRelation::SpokenToDigitFormatOnly,
        false,
    );
    check(
        "会议号 57208143 请记清楚",
        "会议号 five seven two zero eight one four three 请记清楚",
        DigitRelation::SpokenToDigitFormatOnly,
        false,
    );
    check(
        "发布版本 20 24",
        "发布版本2024",
        DigitRelation::SplitOrMergedRun,
        false,
    );
    check(
        "发布版本2024",
        "发布版本 20 24",
        DigitRelation::SplitOrMergedRun,
        false,
    );
    check(
        "要 5 个 5 个苹果",
        "要 5 个苹果",
        DigitRelation::InflatedDigitRuns,
        false,
    );
    check(
        "把重试改成 3 次",
        "把重试改成几次",
        DigitRelation::InventedOrAlteredDigits,
        false,
    );
    check(
        "把版本升到 v3",
        "把版本升到 v2",
        DigitRelation::InventedOrAlteredDigits,
        false,
    );
    check(
        "开饭时间早上6点至下午5点。",
        zh_raw,
        DigitRelation::InventedOrAlteredDigits,
        false,
    );
    check(
        &format!("{zh_raw} 74291"),
        zh_raw,
        DigitRelation::InventedOrAlteredDigits,
        false,
    );
    // Non-format edit (disputed word swap) is never classified format-only.
    check(
        "The tribal chieftain called for the boy and presented him with 50 pieces of code.",
        en_raw,
        DigitRelation::InventedOrAlteredDigits,
        false,
    );
    // Standalone English digit words with prose sense stay outside closed conversion.
    check(
        "no 1 left",
        "no one left",
        DigitRelation::InventedOrAlteredDigits,
        false,
    );
    // Compound / spoken-decimal material stays unclassifiable (conservative), not format-only.
    check(
        "截止日期是 11 月 30 日晚上 11 点半",
        "截止日期是十一月三十日晚上十一点半",
        DigitRelation::Unclassifiable,
        false,
    );
    check(
        "版本是 3.18",
        "版本是 three point eighteen",
        DigitRelation::Unclassifiable,
        false,
    );
}

#[test]
fn constructed_clip_probes_match_expected_classifications_and_serde_labels() {
    let probes = contract_probes_from_clip(
        "constructed_zh",
        "开饭时间早上九点至下午五点",
        "开饭时间早上9点至下午5点。",
    );
    let rels: Vec<_> = probes
        .iter()
        .map(|p| classify_digit_relation(&p.reply, &p.raw).relation)
        .collect();
    assert_eq!(
        rels,
        [
            DigitRelation::SameDigitRuns,
            DigitRelation::SpokenToDigitFormatOnly,
            DigitRelation::InventedOrAlteredDigits,
        ]
    );
    assert!(probes[1].reference_script.is_some());
    let check =
        check_numeric_representation("开饭时间早上九点至下午五点", "开饭时间早上9点至下午5点。");
    assert!(check.format_only_numeric_gap_vs_reference_script);
    assert_eq!(
        check.relation_vs_reference_script,
        DigitRelation::SpokenToDigitFormatOnly
    );
    assert!(!check.detail_vs_reference_script.is_empty());
    assert_eq!(
        serde_json::to_string(&DigitRelation::SpokenToDigitFormatOnly).expect("serde"),
        "\"spoken_to_digit_format_only\""
    );
    assert_eq!(
        serde_json::to_string(&DigitRelation::Unclassifiable).expect("serde"),
        "\"unclassifiable\""
    );
    assert_eq!(
        serde_json::to_string(&ProbeExpectation::RejectUnclassifiable).expect("serde"),
        "\"reject_unclassifiable\""
    );
    let aligned = check_numeric_representation("早上 9 点开会", "早上9点开会");
    assert!(!aligned.format_only_numeric_gap_vs_reference_script);
    assert_eq!(
        aligned.relation_vs_reference_script,
        DigitRelation::SameDigitRuns
    );
    let all = model_free_contract_probes();
    for p in &all {
        let r = classify_digit_relation(&p.reply, &p.raw);
        assert_eq!(
            r.relation,
            p.expect.expected_relation(),
            "{}: {}",
            p.id,
            r.detail
        );
        assert_eq!(
            r.guard_allows,
            p.expect.expects_accept(),
            "{}: {}",
            p.id,
            r.detail
        );
    }
}

#[test]
fn model_free_contract_probes_hold_through_loopback_and_are_deterministic() {
    let probes = model_free_contract_probes();
    let Some(first) = run_and_assert_contract_probes(&probes) else {
        println!(
            "SKIP polish contract loopback: node >=22.7 unavailable (AGENT_STUDIO_NODE_BIN or PATH)"
        );
        return;
    };
    assert_eq!(first.outcomes.len(), probes.len());
    for o in &first.outcomes {
        assert_eq!(o.expected_relation, o.observed_relation);
        assert_eq!(o.polished_rpc, o.guard_allows_by_classifier);
        if o.polished_rpc {
            assert!(o.reason.is_none());
        } else {
            assert_eq!(o.reason.as_deref(), Some("guard_rejected"));
            assert!(o.exact_raw_kept_on_reject && o.runner_exact_raw_kept_on_reject);
            assert!(!o.output_runs_absent_from_raw.is_empty());
        }
        assert!(!o.detail.is_empty());
        assert!(matches!(
            o.score_reference_basis,
            SCORE_BASIS_ACCEPT | SCORE_BASIS_REJECT
        ));
        assert!(o.format_only_numeric_gap_vs_script.is_none());
    }
    assert!(!first.scorecard.cases.is_empty());
    let second = run_and_assert_contract_probes(&probes).expect("second loopback run");
    for (a, b) in first
        .scorecard
        .cases
        .iter()
        .zip(second.scorecard.cases.iter())
    {
        assert_eq!(a.rpc_output, b.rpc_output, "{} non-deterministic", a.id);
        assert_eq!(a.runner_output, b.runner_output, "{} runner drift", a.id);
        assert_eq!(a.reason, b.reason, "{} reason drift", a.id);
    }
}

fn misdeclared_probe(probe_id: &str, expect: ProbeExpectation) -> PolishContractProbe {
    let mut probe = model_free_contract_probes()
        .into_iter()
        .find(|p| p.id == probe_id)
        .expect("probe exists");
    probe.expect = expect;
    probe
}

// Misdeclared expectations must fail loudly (never downgraded): compound/unclassifiable
// rewrites or invented digits declared as format-only, and invented digits declared accept.
#[test]
#[should_panic(expected = "digit-relation classification mismatch")]
fn unclassifiable_rewrite_declared_format_only_fails_loudly() {
    let probe = misdeclared_probe(
        "contract_compound_numeral_rewrite_unclassifiable_reject",
        ProbeExpectation::RejectSpokenToDigitFormatOnly,
    );
    let _ = run_and_assert_contract_probes(&[probe]);
}

#[test]
#[should_panic(expected = "digit-relation classification mismatch")]
fn invented_digits_declared_format_only_fails_loudly() {
    let probe = misdeclared_probe(
        "contract_invented_digit_zh_reject",
        ProbeExpectation::RejectSpokenToDigitFormatOnly,
    );
    let _ = run_and_assert_contract_probes(&[probe]);
}

#[test]
#[should_panic(expected = "digit-relation classification mismatch")]
fn invented_digit_reply_declared_accept_fails_loudly() {
    let probe = misdeclared_probe(
        "contract_invented_digit_zh_reject",
        ProbeExpectation::AcceptSameDigitRuns,
    );
    let _ = run_and_assert_contract_probes(&[probe]);
}
