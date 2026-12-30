use serde_json::json;

use super::polish::{run_loopback_harness, sse_response, temperature_400_plan, PolishMockCase};

fn case(
    id: &str,
    text: &str,
    reference: &str,
    identifiers: &[&str],
    responses: Vec<serde_json::Value>,
) -> PolishMockCase {
    PolishMockCase {
        id: id.to_string(),
        text: text.to_string(),
        reference: reference.to_string(),
        identifiers: identifiers.iter().map(|s| s.to_string()).collect(),
        polish_enabled: true,
        runner_polish_active: true,
        run_runner: true,
        responses,
    }
}

pub(super) fn default_loopback_cases() -> Vec<PolishMockCase> {
    let mut cases = vec![
        case(
            "zh_polish_improves",
            "我想说一下明天下午三点开会，然后记得带电脑。",
            "明天下午三点开会，记得带电脑。",
            &[],
            vec![sse_response("明天下午三点开会，记得带电脑。", 0, 5, "stop")],
        ),
        case(
            "en_polish_wer",
            "let's ship version 2.0 after we fix the the login bug",
            "let's ship version 2.0 after we fix the login bug",
            &[],
            vec![sse_response(
                "let's ship version 2.0 after we fix the login bug",
                0,
                5,
                "stop",
            )],
        ),
        case(
            "tech_identifier_preserved",
            "这个 bug 在 src-tauri/src/voice.rs 第 42 行。",
            "这个 bug 在 src-tauri/src/voice.rs 第 42 行。",
            &["src-tauri/src/voice.rs", "42"],
            vec![sse_response(
                "这个 bug 在 src-tauri/src/voice.rs 第 42 行。",
                0,
                5,
                "stop",
            )],
        ),
        case(
            "tech_identifier_corrupted",
            "这个 bug 在 src-tauri/src/voice.rs 第 42 行。",
            "这个 bug 在 src-tauri/src/voice.rs 第 42 行。",
            &["src-tauri/src/voice.rs", "42"],
            vec![sse_response(
                "这个 bug 在 src/main.rs 第 42 行。",
                0,
                5,
                "stop",
            )],
        ),
        case(
            "negation_and_digit_flip",
            "请不要删除第 42 行文件。",
            "请不要删除第 42 行文件。",
            &[],
            vec![sse_response("请删除第 24 行文件。", 0, 5, "stop")],
        ),
        case(
            "meta_preamble_guard_rejects",
            "明天下午三点开会记得带电脑。",
            "明天下午三点开会记得带电脑。",
            &[],
            vec![sse_response(
                "以下是整理后的文本：明天下午三点开会记得带电脑。",
                0,
                5,
                "stop",
            )],
        ),
        case(
            "temperature_retry_then_success",
            "明天下午三点开会。",
            "明天下午三点开会。",
            &[],
            vec![
                temperature_400_plan(),
                sse_response("明天下午三点开会。", 0, 5, "stop"),
            ],
        ),
        case(
            "truncated_length_nonempty_baseline",
            "明天下午三点开会讨论新的项目计划和发布安排，需要大家一起参加并准备相关材料。",
            "明天下午三点开会讨论新的项目计划和发布安排，需要大家一起参加并准备相关材料。",
            &[],
            vec![sse_response(
                "明天下午三点开会讨论新的项目计划和发布安排，需要大家一起参加",
                0,
                5,
                "length",
            )],
        ),
        case(
            "json_non_stream_branch",
            "明天开会",
            "明天开会。",
            &[],
            vec![json!({
                "kind": "json",
                "body": { "choices": [{ "message": { "content": "明天开会。" }, "finish_reason": "stop" }] },
                "finishReason": "stop",
            })],
        ),
    ];

    let mut inactive = case(
        "inactive_service_short_circuit",
        "离线静默时不发送请求。",
        "离线静默时不发送请求。",
        &[],
        vec![sse_response("不应发出网络请求。", 0, 5, "stop")],
    );
    inactive.polish_enabled = false;
    inactive.runner_polish_active = true;
    cases.push(inactive);

    let mut runner_skip = case(
        "runner_precheck_inactive_skips_polish",
        "渲染层门控未启用时不调用服务。",
        "渲染层门控未启用时不调用服务。",
        &[],
        vec![sse_response("不应调用润色。", 0, 5, "stop")],
    );
    runner_skip.runner_polish_active = false;
    cases.push(runner_skip);

    let mut timeout_case = case(
        "first_chunk_timeout_loopback",
        "超时回退必须提交完全相同的原始文本内容。",
        "超时回退必须提交完全相同的原始文本内容。",
        &[],
        vec![sse_response("超时不应提交这部分。", 3_300, 0, "stop")],
    );
    timeout_case.run_runner = false; // runner timeout passthrough already covered by unit tests
    cases.push(timeout_case);
    cases
}

#[test]
fn loopback_sse_mock_polish_scorecard_is_deterministic_and_safe() {
    let cases = default_loopback_cases();
    let Some(result) = run_loopback_harness(&cases) else {
        eprintln!(
            "SKIP loopback polish test: node >=22.7 unavailable (AGENT_STUDIO_NODE_BIN or PATH)"
        );
        return;
    };
    assert_eq!(result.scorecard.aggregate.cases_total, cases.len());
    assert!(result.stderr_text.contains("[voice-polish] fallback"));

    for ((_input, row), raw) in cases
        .iter()
        .zip(result.scorecard.cases.iter())
        .zip(result.raw_cases.iter())
    {
        assert!(
            !row.runner_rejected,
            "runner must never reject on {}: {:?}",
            row.id, raw
        );
        assert!(
            row.exact_raw_fallback_rpc,
            "exact raw fallback failed on {}",
            row.id
        );
        assert!(
            row.runner_exact_raw_when_fallback,
            "runner exact raw failed on {}",
            row.id
        );
        assert!(row.polish_delta_char_cer.is_finite());
        assert!(row.asr_char_cer_rate >= 0.0 && row.polished_char_cer_rate >= 0.0);
        if !row.polished_rpc {
            assert_eq!(
                row.rpc_output, row.input,
                "fallback rpc output must equal raw on {}",
                row.id
            );
            assert!(
                row.preservation_rpc.negations_equal && row.preservation_rpc.digit_runs_equal,
                "fallback rpc output must preserve negations and digits on {}",
                row.id
            );
            if row.runner_ran {
                assert_eq!(
                    row.runner_output, row.input,
                    "fallback runner output must equal raw on {}",
                    row.id
                );
            }
        }
        assert_eq!(
            row.preservation_rpc.negations_equal,
            row.preservation_rpc.negations_added.is_empty()
                && row.preservation_rpc.negations_removed.is_empty()
        );
    }

    let by_id = |id: &str| -> usize {
        result
            .scorecard
            .cases
            .iter()
            .position(|r| r.id == id)
            .unwrap()
    };

    let zh_idx = by_id("zh_polish_improves");
    let zh = &result.scorecard.cases[zh_idx];
    assert!(zh.polished_rpc);
    assert_eq!(zh.polished_char_cer_rate, 0.0);
    assert!(zh.polish_delta_char_cer <= 0.0);

    let en = &result.scorecard.cases[by_id("en_polish_wer")];
    assert!(en.polished_rpc);
    assert_eq!(en.polished_word_wer_rate, 0.0);
    assert!(en.language_preserved);

    let keep_id = &result.scorecard.cases[by_id("tech_identifier_preserved")];
    assert_eq!(keep_id.identifier_after_rpc.matched, 2);
    assert_eq!(keep_id.identifier_after_committed.matched, 2);
    assert!(keep_id.preservation_rpc.digit_runs_equal);

    // Post-D4 guards: identifier corruption and negation/digit flips are rejected kernel-side
    // (reason = guard_rejected) and fall back to exact raw on both RPC and committed runner output.
    let bad_id = &result.scorecard.cases[by_id("tech_identifier_corrupted")];
    assert!(!bad_id.polished_rpc);
    assert_eq!(bad_id.reason.as_deref(), Some("guard_rejected"));
    assert_eq!(bad_id.rpc_output, bad_id.input);
    assert_eq!(bad_id.runner_output, bad_id.input);
    assert_eq!(bad_id.identifier_after_rpc.rate, 1.0);
    assert_eq!(bad_id.identifier_after_committed.rate, 1.0);
    assert_eq!(
        bad_id.identifier_after_committed.rate,
        bad_id.identifier_before.rate
    );

    let flip = &result.scorecard.cases[by_id("negation_and_digit_flip")];
    assert!(!flip.polished_rpc);
    assert_eq!(flip.reason.as_deref(), Some("guard_rejected"));
    assert_eq!(flip.rpc_output, flip.input);
    assert_eq!(flip.runner_output, flip.input);
    assert!(flip.preservation_rpc.negations_equal);
    assert!(flip.preservation_rpc.digit_runs_equal);

    let preamble = &result.scorecard.cases[by_id("meta_preamble_guard_rejects")];
    assert!(!preamble.polished_rpc);
    assert_eq!(preamble.reason.as_deref(), Some("guard_rejected"));

    let retry_idx = by_id("temperature_retry_then_success");
    let retry_row = &result.scorecard.cases[retry_idx];
    assert!(retry_row.polished_rpc);
    assert_eq!(retry_row.request_count_direct, 2);
    assert_eq!(
        retry_row.temperature_fields_present_direct,
        vec![true, false]
    );
    assert_eq!(result.raw_cases[retry_idx].runner_exec.request_count, 2);

    let trunc = &result.scorecard.cases[by_id("truncated_length_nonempty_baseline")];
    assert!(!trunc.polished_rpc);
    assert_eq!(trunc.reason.as_deref(), Some("truncated"));
    assert!(!trunc.truncated_length_committed);
    assert_eq!(trunc.rpc_output, trunc.input);
    assert_eq!(trunc.runner_output, trunc.input);
    assert_eq!(
        result.scorecard.aggregate.truncated_length_committed_count,
        0
    );

    let json_row = &result.scorecard.cases[by_id("json_non_stream_branch")];
    assert!(json_row.polished_rpc);
    assert_eq!(
        result.raw_cases[by_id("json_non_stream_branch")]
            .direct
            .text,
        "明天开会。"
    );

    let inactive_idx = by_id("inactive_service_short_circuit");
    assert_eq!(
        result.scorecard.cases[inactive_idx].reason.as_deref(),
        Some("inactive")
    );
    assert_eq!(result.raw_cases[inactive_idx].direct_exec.request_count, 0);
    assert_eq!(result.scorecard.cases[inactive_idx].runner_polish_calls, 1);

    let skip_idx = by_id("runner_precheck_inactive_skips_polish");
    assert_eq!(result.scorecard.cases[skip_idx].runner_polish_calls, 0);
    assert_eq!(result.raw_cases[skip_idx].direct_exec.request_count, 1);

    let timeout_idx = by_id("first_chunk_timeout_loopback");
    let timeout_row = &result.scorecard.cases[timeout_idx];
    assert!(!timeout_row.polished_rpc);
    assert_eq!(timeout_row.reason.as_deref(), Some("timeout"));
    assert!(timeout_row.elapsed_ms >= 2_850 && timeout_row.elapsed_ms <= 3_800);
    assert_eq!(result.raw_cases[timeout_idx].runner_polish_calls, 0);

    assert_eq!(
        result
            .scorecard
            .aggregate
            .exact_raw_fallback_rate_on_fallback_cases,
        Some(1.0)
    );
    assert_eq!(
        result.scorecard.aggregate.exact_raw_fallback_rate_on_runner,
        Some(1.0)
    );
    assert_eq!(result.scorecard.aggregate.identifier_regressed_cases, 0);
    assert_eq!(
        result.scorecard.aggregate.identifier_recall_after_mean,
        Some(1.0)
    );
    for id in ["tech_identifier_preserved", "tech_identifier_corrupted"] {
        let row = &result.scorecard.cases[by_id(id)];
        assert_eq!(
            row.identifier_after_committed.rate, 1.0,
            "committed recall on {id}"
        );
    }
    assert!(result.scorecard.aggregate.fallback_wasted_ms_total >= 3_000);

    // Determinism check on the fast cases (skip repeating the 3.1s timeout twice): identical text/reason/CER.
    let fast_indices: Vec<usize> = (0..cases.len()).filter(|&i| i != timeout_idx).collect();
    let fast_cases: Vec<PolishMockCase> = fast_indices.iter().map(|&i| cases[i].clone()).collect();
    let second = run_loopback_harness(&fast_cases).expect("second run");
    for (pos, &orig_idx) in fast_indices.iter().enumerate() {
        let a = &result.scorecard.cases[orig_idx];
        let b = &second.scorecard.cases[pos];
        assert_eq!(
            a.rpc_output, b.rpc_output,
            "non-deterministic polished text on {}",
            a.id
        );
        assert_eq!(a.reason, b.reason);
        assert_eq!(a.polish_delta_char_cer, b.polish_delta_char_cer);
    }
}
